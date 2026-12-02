mod protocol;
mod security;
mod win32_backend;

use std::io::Read;
use std::process::ExitCode;

use protocol::{format_acl_outcomes_json, AclGrantRequest, AclStampRequest, DeniesRequest};
use security::{
    parse_proxy_port_range, EXIT_OK, EXIT_RUNTIME_ERROR, EXIT_USAGE, EXIT_VALIDATION,
    EXIT_WFP_ERROR,
};
use win32_backend::{
    cmd_acl_grant, cmd_acl_restore, cmd_acl_revoke, cmd_acl_stamp, cmd_apply_restricted_token,
    cmd_denies, cmd_exec, cmd_install, cmd_probe_mxc, cmd_profile_forget, cmd_run, cmd_status,
    cmd_uninstall, cmd_user_status, cmd_user_trust_ca, cmd_wfp_status, cmd_wfp_verify,
    AclHolderOptions, ApplyRestrictedTokenOptions, BackendError, ExecOptions, InstallOptions,
    ProfileForgetOptions, RunOptions, StatusOptions, UninstallOptions, WfpVerifyOptions,
};

const VERSION: &str = env!("CARGO_PKG_VERSION");
const SRT_WIN_DISPATCH_ARG1: &str = "--srt-win";
const MAX_DENIES_STDIN_BYTES: u64 = 4 * 1024 * 1024; // 4 MiB

fn print_usage() {
    eprintln!(
        "srt-win {VERSION} — Native Win32 Sandbox Helper\n\
         \n\
         USAGE:\n\
           srt-win --version\n\
           srt-win status [--sublayer-guid <guid>] [--json]\n\
           srt-win user status [--json]\n\
           srt-win user trust-ca <caCertPath>\n\
           srt-win install [--user <name>] [--sid <sid>] [--sublayer-guid <guid>] [--proxy-port-range <start>-<end>] [--allow-loopback|--no-allow-loopback] [--no-net] [--force]\n\
           srt-win uninstall [--user <name>] [--sublayer-guid <guid>] [--keep-user]\n\
           srt-win wfp status [--sublayer-guid <guid>] [--json]\n\
           srt-win wfp verify [--target <host:port>]\n\
           srt-win acl <grant|revoke|stamp|restore> --holder-pid <pid> --sandbox-user-sid <sid> [--json]\n\
           srt-win profile forget [--sid <sid>]\n\
           srt-win denies [--sid <sid>] [--deadline-ms <ms>]\n\
           srt-win probe-mxc\n\
           srt-win exec [--quiet] [--deny-read <p>]... [--deny-write <p>]... [--env KEY=VAL]... [--cwd <dir>] -- <program> [args...]\n\
           srt-win run [--cwd <dir>] [--proxy-port <port>] [--http-proxy <url>] [--https-proxy <url>] [--env KEY=VAL]... [--sublayer-guid <guid>] [--no-net] [--allow-loopback] [--block-clipboard-read] [--block-clipboard-write] [--block-input-injection] -- <program> [args...]"
    );
}

fn require_flag_value(args: &[String], idx: &mut usize, flag: &str) -> Result<String, BackendError> {
    *idx += 1;
    args.get(*idx)
        .cloned()
        .ok_or_else(|| BackendError {
            exit_code: EXIT_USAGE,
            message: format!("Missing value for flag '{flag}'"),
        })
}

fn read_bounded_stdin_utf8(context: &str) -> Result<String, BackendError> {
    let mut raw_bytes = Vec::new();
    std::io::stdin()
        .take(MAX_DENIES_STDIN_BYTES + 1)
        .read_to_end(&mut raw_bytes)
        .map_err(|e| BackendError::runtime(format!("Failed to read {context} JSON from stdin: {e}")))?;
    if (raw_bytes.len() as u64) > MAX_DENIES_STDIN_BYTES {
        return Err(BackendError::validation(format!(
            "{context} JSON input exceeds maximum allowed size of {MAX_DENIES_STDIN_BYTES} bytes"
        )));
    }
    let stdin_buf = String::from_utf8(raw_bytes)
        .map_err(|_| BackendError::validation(format!("{context} JSON stdin must be valid UTF-8")))?;
    let trimmed = stdin_buf.trim();
    if trimmed.is_empty() {
        return Err(BackendError {
            exit_code: EXIT_VALIDATION,
            message: format!("Expected {context} JSON on stdin"),
        });
    }
    Ok(trimmed.to_string())
}

fn handle_status(args: &[String]) -> Result<i32, BackendError> {
    let mut opts = StatusOptions::default();
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--sublayer-guid" => {
                opts.sublayer_guid = Some(require_flag_value(args, &mut i, "--sublayer-guid")?);
            }
            "--json" => {}
            other => {
                return Err(BackendError {
                    exit_code: EXIT_USAGE,
                    message: format!("Unknown flag '{other}' for 'status'"),
                });
            }
        }
        i += 1;
    }
    let resp = cmd_status(&opts)?;
    println!("{}", resp.to_json());
    Ok(EXIT_OK)
}

fn handle_user(args: &[String]) -> Result<i32, BackendError> {
    let Some((sub, rest)) = args.split_first() else {
        return Err(BackendError {
            exit_code: EXIT_USAGE,
            message: "Expected subcommand after 'user' ('status' or 'trust-ca')".to_string(),
        });
    };
    match sub.as_str() {
        "status" => {
            for arg in rest {
                if arg != "--json" {
                    return Err(BackendError {
                        exit_code: EXIT_USAGE,
                        message: format!("Unknown flag '{arg}' for 'user status'"),
                    });
                }
            }
            let resp = cmd_user_status()?;
            println!("{}", resp.to_user_status_json());
            Ok(EXIT_OK)
        }
        "trust-ca" => {
            let mut cert_path: Option<String> = None;
            for arg in rest {
                if arg.starts_with('-') {
                    return Err(BackendError {
                        exit_code: EXIT_USAGE,
                        message: format!("Unknown flag '{arg}' for 'user trust-ca'"),
                    });
                }
                if cert_path.is_some() {
                    return Err(BackendError {
                        exit_code: EXIT_USAGE,
                        message: "Unexpected extra argument for 'user trust-ca'".to_string(),
                    });
                }
                cert_path = Some(arg.clone());
            }
            let path = cert_path.ok_or_else(|| BackendError {
                exit_code: EXIT_USAGE,
                message: "Missing certificate path for 'user trust-ca'".to_string(),
            })?;
            cmd_user_trust_ca(&path)?;
            Ok(EXIT_OK)
        }
        other => Err(BackendError {
            exit_code: EXIT_USAGE,
            message: format!("Unknown 'user' subcommand '{other}'; expected 'status' or 'trust-ca'"),
        }),
    }
}

fn handle_install(args: &[String]) -> Result<i32, BackendError> {
    let mut opts = InstallOptions::default();
    let mut i = 0;
    while i < args.len() {
        let flag = args[i].as_str();
        match flag {
            "--user" | "--sandbox-user" => {
                opts.sandbox_user = require_flag_value(args, &mut i, flag)?;
                opts.sandbox_user_explicit = true;
            }
            "--sid" | "--real-user-sid" => {
                opts.real_user_sid = Some(require_flag_value(args, &mut i, flag)?);
            }
            "--sublayer-guid" => {
                opts.sublayer_guid = require_flag_value(args, &mut i, "--sublayer-guid")?;
            }
            "--proxy-port-range" => {
                let raw = require_flag_value(args, &mut i, "--proxy-port-range")?;
                let (start, end) = parse_proxy_port_range(&raw).map_err(BackendError::validation)?;
                opts.proxy_port_range = [start, end];
                opts.proxy_port_range_explicit = true;
            }
            "--allow-loopback" => {
                opts.allow_loopback = true;
            }
            "--no-allow-loopback" => {
                opts.allow_loopback = false;
            }
            "--no-net" => {
                opts.no_net = true;
            }
            "--force" => {
                opts.force = true;
            }
            "--uac-child" => {
                opts.uac_child = true;
            }
            "--json" => {}
            other => {
                return Err(BackendError {
                    exit_code: EXIT_USAGE,
                    message: format!("Unknown flag '{other}' for 'install'"),
                });
            }
        }
        i += 1;
    }

    // R1-C2: Enforce `--no-net` precedence over `--allow-loopback` regardless of CLI flag order.
    if opts.no_net {
        opts.allow_loopback = false;
    }

    let resp = cmd_install(&opts)?;
    println!("{}", resp.to_json());
    Ok(EXIT_OK)
}

fn handle_uninstall(args: &[String]) -> Result<i32, BackendError> {
    let mut opts = UninstallOptions::default();
    let mut i = 0;
    while i < args.len() {
        let flag = args[i].as_str();
        match flag {
            "--user" | "--sandbox-user" => {
                opts.sandbox_user = require_flag_value(args, &mut i, flag)?;
            }
            "--sublayer-guid" => {
                opts.sublayer_guid = require_flag_value(args, &mut i, "--sublayer-guid")?;
            }
            "--keep-user" => {
                opts.keep_user = true;
            }
            "--uac-child" => {
                opts.uac_child = true;
            }
            "--json" => {}
            other => {
                return Err(BackendError {
                    exit_code: EXIT_USAGE,
                    message: format!("Unknown flag '{other}' for 'uninstall'"),
                });
            }
        }
        i += 1;
    }

    let resp = cmd_uninstall(&opts)?;
    println!("{}", resp.to_json());
    Ok(EXIT_OK)
}

fn handle_wfp(args: &[String]) -> Result<i32, BackendError> {
    let Some((sub, rest)) = args.split_first() else {
        return Err(BackendError {
            exit_code: EXIT_USAGE,
            message: "Expected subcommand after 'wfp' ('status' or 'verify')".to_string(),
        });
    };
    match sub.as_str() {
        "status" => {
            let mut opts = StatusOptions::default();
            let mut i = 0;
            while i < rest.len() {
                match rest[i].as_str() {
                    "--sublayer-guid" => {
                        opts.sublayer_guid =
                            Some(require_flag_value(rest, &mut i, "--sublayer-guid")?);
                    }
                    "--json" => {}
                    other => {
                        return Err(BackendError {
                            exit_code: EXIT_USAGE,
                            message: format!("Unknown flag '{other}' for 'wfp status'"),
                        });
                    }
                }
                i += 1;
            }
            let resp = cmd_wfp_status(&opts)?;
            println!("{}", resp.to_wfp_status_json());
            Ok(EXIT_OK)
        }
        "verify" => {
            let mut opts = WfpVerifyOptions::default();
            let mut i = 0;
            while i < rest.len() {
                match rest[i].as_str() {
                    "--target" => {
                        opts.target = require_flag_value(rest, &mut i, "--target")?;
                    }
                    "--json" => {}
                    other => {
                        return Err(BackendError {
                            exit_code: EXIT_USAGE,
                            message: format!("Unknown flag '{other}' for 'wfp verify'"),
                        });
                    }
                }
                i += 1;
            }
            let resp = cmd_wfp_verify(&opts)?;
            println!("{}", resp.to_json());
            match resp.egress_probe.as_str() {
                "blocked" => Ok(EXIT_OK),
                "allowed" | "connected" => Ok(EXIT_VALIDATION),
                _ => Ok(EXIT_WFP_ERROR),
            }
        }
        other => Err(BackendError {
            exit_code: EXIT_USAGE,
            message: format!("Unknown 'wfp' subcommand '{other}'; expected 'status' or 'verify'"),
        }),
    }
}

fn handle_profile(args: &[String]) -> Result<i32, BackendError> {
    let Some((sub, rest)) = args.split_first() else {
        return Err(BackendError {
            exit_code: EXIT_USAGE,
            message: "Expected subcommand after 'profile' (e.g. 'profile forget')".to_string(),
        });
    };
    if sub != "forget" {
        return Err(BackendError {
            exit_code: EXIT_USAGE,
            message: format!("Unknown 'profile' subcommand '{sub}'; expected 'forget'"),
        });
    }

    let mut opts = ProfileForgetOptions::default();
    let mut i = 0;
    while i < rest.len() {
        match rest[i].as_str() {
            "--sid" => {
                opts.sid = Some(require_flag_value(rest, &mut i, "--sid")?);
            }
            "--json" => {}
            other => {
                return Err(BackendError {
                    exit_code: EXIT_USAGE,
                    message: format!("Unknown flag '{other}' for 'profile forget'"),
                });
            }
        }
        i += 1;
    }

    let resp = cmd_profile_forget(&opts)?;
    println!("{}", resp.to_json());
    Ok(EXIT_OK)
}

fn handle_denies(args: &[String]) -> Result<i32, BackendError> {
    let mut flag_sid: Option<String> = None;
    let mut flag_deadline_ms: Option<u64> = None;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--sid" => {
                flag_sid = Some(require_flag_value(args, &mut i, "--sid")?);
            }
            "--deadline-ms" => {
                let raw = require_flag_value(args, &mut i, "--deadline-ms")?;
                let parsed = raw.parse::<u64>().map_err(|_| {
                    BackendError::validation(format!("Invalid --deadline-ms value '{raw}'"))
                })?;
                flag_deadline_ms = Some(parsed);
            }
            "--json" => {}
            other => {
                return Err(BackendError {
                    exit_code: EXIT_USAGE,
                    message: format!("Unknown flag '{other}' for 'denies'"),
                });
            }
        }
        i += 1;
    }

    let mut raw_bytes = Vec::new();
    std::io::stdin()
        .take(MAX_DENIES_STDIN_BYTES + 1)
        .read_to_end(&mut raw_bytes)
        .map_err(|e| BackendError::runtime(format!("Failed to read denies JSON from stdin: {e}")))?;
    if (raw_bytes.len() as u64) > MAX_DENIES_STDIN_BYTES {
        return Err(BackendError::validation(format!(
            "Denies JSON input exceeds maximum allowed size of {MAX_DENIES_STDIN_BYTES} bytes"
        )));
    }
    let stdin_buf = String::from_utf8(raw_bytes)
        .map_err(|_| BackendError::validation("Denies JSON stdin must be valid UTF-8"))?;

    let trimmed = stdin_buf.trim();
    if trimmed.is_empty() {
        return Err(BackendError {
            exit_code: EXIT_VALIDATION,
            message: "Expected DeniesRequest JSON on stdin".to_string(),
        });
    }

    let mut req = DeniesRequest::from_json(trimmed).map_err(BackendError::validation)?;
    if flag_sid.is_some() {
        req.sid = flag_sid;
    }
    if flag_deadline_ms.is_some() {
        req.deadline_ms = flag_deadline_ms;
    }

    let resp = cmd_denies(&req)?;
    println!("{}", resp.to_json());
    Ok(EXIT_OK)
}

fn handle_probe_mxc(args: &[String]) -> Result<i32, BackendError> {
    for arg in args {
        if arg != "--json" {
            return Err(BackendError {
                exit_code: EXIT_USAGE,
                message: format!("Unknown flag '{arg}' for 'probe-mxc'"),
            });
        }
    }
    let resp = cmd_probe_mxc()?;
    println!("{}", resp.to_json());
    Ok(EXIT_OK)
}

fn handle_run(args: &[String]) -> Result<i32, BackendError> {
    let mut cwd: Option<String> = None;
    let mut proxy_port: Option<u16> = None;
    let mut http_proxy: Option<String> = None;
    let mut https_proxy: Option<String> = None;
    let mut sublayer_guid: Option<String> = None;
    let mut no_net = false;
    let mut extra_env: Vec<(String, String)> = Vec::new();
    let mut allow_loopback = true;
    let mut block_clipboard_read = true;
    let mut block_clipboard_write = true;
    let mut block_input_injection = true;

    let mut i = 0;
    let mut cmd_start: Option<usize> = None;

    while i < args.len() {
        match args[i].as_str() {
            "--" => {
                cmd_start = Some(i + 1);
                break;
            }
            "--cwd" => {
                cwd = Some(require_flag_value(args, &mut i, "--cwd")?);
            }
            "--proxy-port" => {
                let raw = require_flag_value(args, &mut i, "--proxy-port")?;
                let port = raw.parse::<u16>().map_err(|_| {
                    BackendError::validation(format!("Invalid --proxy-port value '{raw}'"))
                })?;
                proxy_port = Some(port);
            }
            "--http-proxy" => {
                http_proxy = Some(require_flag_value(args, &mut i, "--http-proxy")?);
            }
            "--https-proxy" => {
                https_proxy = Some(require_flag_value(args, &mut i, "--https-proxy")?);
            }
            "--sublayer-guid" => {
                sublayer_guid = Some(require_flag_value(args, &mut i, "--sublayer-guid")?);
            }
            "--no-net" => {
                no_net = true;
            }
            "--env" => {
                let raw = require_flag_value(args, &mut i, "--env")?;
                let Some((k, v)) = raw.split_once('=') else {
                    return Err(BackendError::validation(format!(
                        "Invalid --env entry '{raw}': expected KEY=VAL"
                    )));
                };
                if k.is_empty()
                    || k.contains('\0')
                    || k.contains('\r')
                    || k.contains('\n')
                    || v.contains('\0')
                {
                    return Err(BackendError::validation(format!(
                        "Invalid --env entry '{raw}': malformed key or NUL/newline byte"
                    )));
                }
                extra_env.push((k.to_string(), v.to_string()));
            }
            "--allow-loopback" => {
                allow_loopback = true;
            }
            "--no-allow-loopback" => {
                allow_loopback = false;
            }
            "--block-clipboard-read" => {
                block_clipboard_read = true;
            }
            "--allow-clipboard-read" => {
                block_clipboard_read = false;
            }
            "--block-clipboard-write" => {
                block_clipboard_write = true;
            }
            "--allow-clipboard-write" => {
                block_clipboard_write = false;
            }
            "--block-input-injection" => {
                block_input_injection = true;
            }
            "--allow-input-injection" => {
                block_input_injection = false;
            }
            other if other.starts_with('-') => {
                return Err(BackendError {
                    exit_code: EXIT_USAGE,
                    message: format!("Unknown flag '{other}' for 'run'"),
                });
            }
            _ => {
                cmd_start = Some(i);
                break;
            }
        }
        i += 1;
    }

    let start = cmd_start.ok_or_else(|| BackendError {
        exit_code: EXIT_USAGE,
        message: "Missing command to execute for 'run'".to_string(),
    })?;
    let cmd_slice = &args[start..];
    let Some((program, program_args)) = cmd_slice.split_first() else {
        return Err(BackendError {
            exit_code: EXIT_USAGE,
            message: "Missing command after '--' for 'run'".to_string(),
        });
    };

    let opts = RunOptions {
        program: program.clone(),
        args: program_args.to_vec(),
        cwd,
        proxy_port,
        http_proxy,
        https_proxy,
        sublayer_guid,
        no_net,
        extra_env,
        allow_loopback,
        block_clipboard_read,
        block_clipboard_write,
        block_input_injection,
    };

    cmd_run(&opts)
}

fn handle_apply_restricted_token(args: &[String]) -> Result<i32, BackendError> {
    let mut cwd: Option<String> = None;
    let mut i = 0;
    let mut cmd_start: Option<usize> = None;

    while i < args.len() {
        match args[i].as_str() {
            "--" => {
                cmd_start = Some(i + 1);
                break;
            }
            "--cwd" => {
                cwd = Some(require_flag_value(args, &mut i, "--cwd")?);
            }
            other if other.starts_with('-') => {
                return Err(BackendError {
                    exit_code: EXIT_USAGE,
                    message: format!("Unknown flag '{other}' for '--apply-restricted-token'"),
                });
            }
            _ => {
                cmd_start = Some(i);
                break;
            }
        }
        i += 1;
    }

    let start = cmd_start.ok_or_else(|| BackendError {
        exit_code: EXIT_USAGE,
        message: "Missing command to execute for '--apply-restricted-token'".to_string(),
    })?;
    let cmd_slice = &args[start..];
    let Some((program, program_args)) = cmd_slice.split_first() else {
        return Err(BackendError {
            exit_code: EXIT_USAGE,
            message: "Missing command after '--' for '--apply-restricted-token'".to_string(),
        });
    };

    let opts = ApplyRestrictedTokenOptions {
        program: program.clone(),
        args: program_args.to_vec(),
        cwd,
    };

    cmd_apply_restricted_token(&opts)
}

fn parse_acl_holder_flags(sub: &str, args: &[String]) -> Result<AclHolderOptions, BackendError> {
    let mut holder_pid: Option<u32> = None;
    let mut sandbox_user_sid: Option<String> = None;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--holder-pid" => {
                let raw = require_flag_value(args, &mut i, "--holder-pid")?;
                let parsed = raw.parse::<u32>().map_err(|_| {
                    BackendError::validation(format!("Invalid --holder-pid value '{raw}'"))
                })?;
                holder_pid = Some(parsed);
            }
            "--sandbox-user-sid" => {
                sandbox_user_sid = Some(require_flag_value(args, &mut i, "--sandbox-user-sid")?);
            }
            "--json" => {}
            other => {
                return Err(BackendError {
                    exit_code: EXIT_USAGE,
                    message: format!("Unknown flag '{other}' for 'acl {sub}'"),
                });
            }
        }
        i += 1;
    }
    let pid = holder_pid.ok_or_else(|| BackendError {
        exit_code: EXIT_USAGE,
        message: format!("Missing required flag '--holder-pid' for 'acl {sub}'"),
    })?;
    let sid = sandbox_user_sid.ok_or_else(|| BackendError {
        exit_code: EXIT_USAGE,
        message: format!("Missing required flag '--sandbox-user-sid' for 'acl {sub}'"),
    })?;
    Ok(AclHolderOptions {
        holder_pid: pid,
        sandbox_user_sid: sid,
    })
}

fn handle_acl(args: &[String]) -> Result<i32, BackendError> {
    let Some((sub, rest)) = args.split_first() else {
        return Err(BackendError {
            exit_code: EXIT_USAGE,
            message: "Expected subcommand after 'acl' ('grant', 'revoke', 'stamp', or 'restore')"
                .to_string(),
        });
    };
    match sub.as_str() {
        "grant" => {
            let holder = parse_acl_holder_flags("grant", rest)?;
            let raw = read_bounded_stdin_utf8("AclGrantRequest")?;
            let req = AclGrantRequest::from_json(&raw).map_err(BackendError::validation)?;
            cmd_acl_grant(&holder, &req)?;
            Ok(EXIT_OK)
        }
        "revoke" => {
            let holder = parse_acl_holder_flags("revoke", rest)?;
            let outcomes = cmd_acl_revoke(&holder)?;
            println!("{}", format_acl_outcomes_json(&outcomes));
            Ok(EXIT_OK)
        }
        "stamp" => {
            let holder = parse_acl_holder_flags("stamp", rest)?;
            let raw = read_bounded_stdin_utf8("AclStampRequest")?;
            let req = AclStampRequest::from_json(&raw).map_err(BackendError::validation)?;
            cmd_acl_stamp(&holder, &req)?;
            Ok(EXIT_OK)
        }
        "restore" => {
            let holder = parse_acl_holder_flags("restore", rest)?;
            let outcomes = cmd_acl_restore(&holder)?;
            println!("{}", format_acl_outcomes_json(&outcomes));
            Ok(EXIT_OK)
        }
        other => Err(BackendError {
            exit_code: EXIT_USAGE,
            message: format!(
                "Unknown 'acl' subcommand '{other}'; expected 'grant', 'revoke', 'stamp', or 'restore'"
            ),
        }),
    }
}

fn handle_exec(args: &[String]) -> Result<i32, BackendError> {
    let mut quiet = false;
    let mut deny_read: Vec<String> = Vec::new();
    let mut deny_write: Vec<String> = Vec::new();
    let mut cwd: Option<String> = None;
    let mut proxy_port: Option<u16> = None;
    let mut http_proxy: Option<String> = None;
    let mut https_proxy: Option<String> = None;
    let mut sublayer_guid: Option<String> = None;
    let mut no_net = false;
    let mut extra_env: Vec<(String, String)> = Vec::new();
    let mut allow_loopback = true;
    let mut block_clipboard_read = true;
    let mut block_clipboard_write = true;
    let mut block_input_injection = true;

    let mut i = 0;
    let mut cmd_start: Option<usize> = None;

    while i < args.len() {
        match args[i].as_str() {
            "--" => {
                cmd_start = Some(i + 1);
                break;
            }
            "--quiet" => {
                quiet = true;
            }
            "--deny-read" => {
                deny_read.push(require_flag_value(args, &mut i, "--deny-read")?);
            }
            "--deny-write" => {
                deny_write.push(require_flag_value(args, &mut i, "--deny-write")?);
            }
            "--cwd" => {
                cwd = Some(require_flag_value(args, &mut i, "--cwd")?);
            }
            "--proxy-port" => {
                let raw = require_flag_value(args, &mut i, "--proxy-port")?;
                let port = raw.parse::<u16>().map_err(|_| {
                    BackendError::validation(format!("Invalid --proxy-port value '{raw}'"))
                })?;
                proxy_port = Some(port);
            }
            "--http-proxy" => {
                http_proxy = Some(require_flag_value(args, &mut i, "--http-proxy")?);
            }
            "--https-proxy" => {
                https_proxy = Some(require_flag_value(args, &mut i, "--https-proxy")?);
            }
            "--sublayer-guid" => {
                sublayer_guid = Some(require_flag_value(args, &mut i, "--sublayer-guid")?);
            }
            "--no-net" => {
                no_net = true;
            }
            "--env" => {
                let raw = require_flag_value(args, &mut i, "--env")?;
                let Some((k, v)) = raw.split_once('=') else {
                    return Err(BackendError::validation(format!(
                        "Invalid --env entry '{raw}': expected KEY=VAL"
                    )));
                };
                if k.is_empty()
                    || k.contains('\0')
                    || k.contains('\r')
                    || k.contains('\n')
                    || v.contains('\0')
                {
                    return Err(BackendError::validation(format!(
                        "Invalid --env entry '{raw}': malformed key or NUL/newline byte"
                    )));
                }
                extra_env.push((k.to_string(), v.to_string()));
            }
            "--allow-loopback" => {
                allow_loopback = true;
            }
            "--no-allow-loopback" => {
                allow_loopback = false;
            }
            "--block-clipboard-read" => {
                block_clipboard_read = true;
            }
            "--allow-clipboard-read" => {
                block_clipboard_read = false;
            }
            "--block-clipboard-write" => {
                block_clipboard_write = true;
            }
            "--allow-clipboard-write" => {
                block_clipboard_write = false;
            }
            "--block-input-injection" => {
                block_input_injection = true;
            }
            "--allow-input-injection" => {
                block_input_injection = false;
            }
            other if other.starts_with('-') => {
                return Err(BackendError {
                    exit_code: EXIT_USAGE,
                    message: format!("Unknown flag '{other}' for 'exec'"),
                });
            }
            _ => {
                cmd_start = Some(i);
                break;
            }
        }
        i += 1;
    }

    let start = cmd_start.ok_or_else(|| BackendError {
        exit_code: EXIT_USAGE,
        message: "Missing command to execute for 'exec'".to_string(),
    })?;
    let cmd_slice = &args[start..];
    let Some((program, program_args)) = cmd_slice.split_first() else {
        return Err(BackendError {
            exit_code: EXIT_USAGE,
            message: "Missing command after '--' for 'exec'".to_string(),
        });
    };

    let opts = ExecOptions {
        run: RunOptions {
            program: program.clone(),
            args: program_args.to_vec(),
            cwd,
            proxy_port,
            http_proxy,
            https_proxy,
            sublayer_guid,
            no_net,
            extra_env,
            allow_loopback,
            block_clipboard_read,
            block_clipboard_write,
            block_input_injection,
        },
        quiet,
        deny_read,
        deny_write,
    };

    cmd_exec(&opts)
}

/// Strips optional leading `--srt-win` (`SRT_WIN_DISPATCH_ARG1`) passed by
/// `@anthropic-ai/sandbox-runtime` multicall dispatch before subcommand routing.
fn strip_dispatch_sentinel(args: &[String]) -> &[String] {
    if args.first().map(String::as_str) == Some(SRT_WIN_DISPATCH_ARG1) {
        &args[1..]
    } else {
        args
    }
}

fn dispatch(raw_args: &[String]) -> Result<i32, BackendError> {
    let args = strip_dispatch_sentinel(raw_args);
    let Some((cmd, rest)) = args.split_first() else {
        print_usage();
        return Err(BackendError {
            exit_code: EXIT_USAGE,
            message: "No subcommand provided".to_string(),
        });
    };

    match cmd.as_str() {
        "--version" | "-V" | "version" => {
            println!("srt-win {VERSION}");
            Ok(EXIT_OK)
        }
        "--help" | "-h" | "help" => {
            print_usage();
            Ok(EXIT_OK)
        }
        "--apply-restricted-token" => handle_apply_restricted_token(rest),
        "status" => handle_status(rest),
        "user" => handle_user(rest),
        "install" => handle_install(rest),
        "uninstall" => handle_uninstall(rest),
        "wfp" => handle_wfp(rest),
        "acl" => handle_acl(rest),
        "profile" => handle_profile(rest),
        "denies" => handle_denies(rest),
        "probe-mxc" => handle_probe_mxc(rest),
        "exec" => handle_exec(rest),
        "run" => handle_run(rest),
        other => {
            print_usage();
            Err(BackendError {
                exit_code: EXIT_USAGE,
                message: format!("Unknown subcommand '{other}'"),
            })
        }
    }
}

/// Maps an `i32` process exit code to a POSIX/Windows `u8` `ExitCode` without
/// ever clamping non-zero/negative NTSTATUS crash codes (e.g. `0xC0000005` = `-1073741819`) to `0`.
fn normalize_exit_code(code: i32) -> u8 {
    if code == 0 {
        0
    } else if (1..=255).contains(&code) {
        code as u8
    } else {
        1
    }
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match dispatch(&args) {
        Ok(code) => ExitCode::from(normalize_exit_code(code)),
        Err(err) => {
            eprintln!("srt-win: {}", err.message);
            let code = if err.exit_code == 0 {
                EXIT_RUNTIME_ERROR
            } else {
                err.exit_code
            };
            ExitCode::from(normalize_exit_code(code))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_exit_codes_without_clamping_ntstatus_to_zero() {
        assert_eq!(normalize_exit_code(0), 0);
        assert_eq!(normalize_exit_code(1), 1);
        assert_eq!(normalize_exit_code(10), 10);
        assert_eq!(normalize_exit_code(19), 19);
        assert_eq!(normalize_exit_code(255), 255);
        // P1-7: Windows ACCESS_VIOLATION 0xC0000005 as i32 (-1073741819) must map to 1, never 0
        assert_eq!(normalize_exit_code(0xC000_0005u32 as i32), 1);
        assert_eq!(normalize_exit_code(-1), 1);
        assert_eq!(normalize_exit_code(256), 1);
        assert_eq!(normalize_exit_code(i32::MIN), 1);
        assert_eq!(normalize_exit_code(i32::MAX), 1);
    }

    #[test]
    fn strips_optional_srt_win_dispatch_sentinel() {
        let with_sentinel = vec!["--srt-win".to_string(), "user".to_string(), "status".to_string()];
        assert_eq!(
            strip_dispatch_sentinel(&with_sentinel),
            &["user".to_string(), "status".to_string()]
        );
        let without = vec!["status".to_string()];
        assert_eq!(strip_dispatch_sentinel(&without), &["status".to_string()]);
    }
}
