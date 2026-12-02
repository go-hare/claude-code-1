use super::common::*;
use super::win_account::*;
use super::win_acl::{cmd_acl_restore, cmd_acl_stamp};
use super::win_ffi::*;
use super::win_wfp::{check_wfp_sublayer_state, WfpCheckState};
use crate::protocol::{AclStampRequest, MxcProbeResponse, MxcProbes, MxcUiCapabilities};
use crate::security::{
    build_windows_command_line, strip_verbatim_prefix_checked, DEFAULT_WFP_SUBLAYER_GUID,
};
use std::ffi::{c_void, OsStr};
use std::os::windows::ffi::OsStrExt;
use std::ptr;

fn check_write_restricted_token_supported() -> bool {
    unsafe {
        let mut token: Handle = ptr::null_mut();
        if OpenProcessToken(
            GetCurrentProcess(),
            TOKEN_DUPLICATE | TOKEN_QUERY | TOKEN_ADJUST_DEFAULT,
            &mut token,
        ) == FALSE
        {
            return false;
        }
        let _token_guard = OwnedHandle(token);
        create_sandbox_restricted_token(token).is_ok()
    }
}

fn probe_job_ui_isolation() -> bool {
    unsafe {
        let job = CreateJobObjectW(ptr::null(), ptr::null());
        if job.is_null() {
            return false;
        }
        let _job_guard = OwnedHandle(job);
        // R3-P0-5: Include JOB_OBJECT_UILIMIT_HANDLES so probe matches actual input-injection restriction.
        let ui = JobObjectBasicUiRestrictions {
            ui_restrictions_class: JOB_OBJECT_UILIMIT_HANDLES
                | JOB_OBJECT_UILIMIT_READCLIPBOARD
                | JOB_OBJECT_UILIMIT_WRITECLIPBOARD
                | JOB_OBJECT_UILIMIT_DESKTOP
                | JOB_OBJECT_UILIMIT_GLOBALATOMS,
        };
        SetInformationJobObject(
            job,
            JOB_OBJECT_BASIC_UI_RESTRICTIONS,
            &ui as *const _ as *const c_void,
            std::mem::size_of::<JobObjectBasicUiRestrictions>() as Dword,
        ) != FALSE
    }
}

unsafe fn parse_utf16_env_block(env_ptr: *const u16) -> Vec<(String, String)> {
    let mut vars = Vec::new();
    let mut p = env_ptr;
    loop {
        if *p == 0 {
            break;
        }
        let mut len = 0usize;
        while *p.add(len) != 0 {
            len += 1;
        }
        let entry = String::from_utf16_lossy(std::slice::from_raw_parts(p, len));
        if let Some((k, v)) = entry.split_once('=') {
            if !k.is_empty() {
                vars.push((k.to_string(), v.to_string()));
            }
        }
        p = p.add(len + 1);
    }
    vars
}

fn build_windows_env_block(
    token: Handle,
    opts: &RunOptions,
    validated: &ValidatedRunOptions,
    exec_mode: bool,
) -> Result<Vec<u16>, BackendError> {
    // P0-4 & R3-P1-4: Build child env from CreateEnvironmentBlock (b_inherit = FALSE) for the
    // sandbox token; if unavailable, fall back ONLY to a scrubbed minimal safe allowlist
    // (excluding host user TEMP/TMP).
    let mut vars: Vec<(String, String)> = unsafe {
        let mut env_ptr: *mut c_void = ptr::null_mut();
        if CreateEnvironmentBlock(&mut env_ptr, token, FALSE) != FALSE && !env_ptr.is_null() {
            let parsed = parse_utf16_env_block(env_ptr as *const u16);
            DestroyEnvironmentBlock(env_ptr);
            parsed
        } else {
            filter_safe_fallback_env(std::env::vars().collect())
        }
    };

    // Always scrub any sensitive credentials/tokens from base environment first.
    vars.retain(|(k, _)| !is_sensitive_env_var(k));

    let mut set_var = |key: &str, val: String, allow_masked_overlay: bool| {
        if key.eq_ignore_ascii_case("SRT_WIN_SANDBOX_PASSWORD") {
            return;
        }
        if !allow_masked_overlay && is_sensitive_env_var(key) {
            return;
        }
        if let Some(existing) = vars.iter_mut().find(|(k, _)| k.eq_ignore_ascii_case(key)) {
            existing.1 = val;
        } else {
            vars.push((key.to_string(), val));
        }
    };

    // R3-P1-4: Forward allowlisted CA trust-bundle and proxy vars from parent env.
    for (k, v) in std::env::vars() {
        if is_safe_ca_or_proxy_env_var(&k) && !is_sensitive_env_var(&k) {
            set_var(&k, v, false);
        }
    }

    // R3-P1-4: Merge explicit --env KEY=VAL overrides.
    for (k, v) in &opts.extra_env {
        set_var(k, v.clone(), exec_mode);
    }

    if !exec_mode {
        vars.retain(|(k, _)| !is_sensitive_env_var(k));
    }

    // S2: When --no-allow-loopback or --no-net is set, strip inherited NO_PROXY/no_proxy
    // (and proxy env vars for --no-net) so child tools never bypass proxy/loopback policy.
    if opts.no_net {
        vars.retain(|(k, _)| {
            !k.eq_ignore_ascii_case("HTTP_PROXY")
                && !k.eq_ignore_ascii_case("HTTPS_PROXY")
                && !k.eq_ignore_ascii_case("ALL_PROXY")
                && !k.eq_ignore_ascii_case("NO_PROXY")
        });
    } else if !opts.allow_loopback {
        vars.retain(|(k, _)| !k.eq_ignore_ascii_case("NO_PROXY"));
    }

    let mut set_final_var = |key: &str, val: String| {
        if let Some(existing) = vars.iter_mut().find(|(k, _)| k.eq_ignore_ascii_case(key)) {
            existing.1 = val;
        } else {
            vars.push((key.to_string(), val));
        }
    };
    if !opts.no_net {
        // L4: Windows environment keys are case-insensitive; set canonical uppercase once.
        if let Some(ref http) = validated.http_proxy {
            set_final_var("HTTP_PROXY", http.clone());
        }
        if let Some(ref https) = validated.https_proxy {
            set_final_var("HTTPS_PROXY", https.clone());
        }
        if !exec_mode && opts.allow_loopback {
            set_final_var("NO_PROXY", "127.0.0.1,localhost".to_string());
        }
    }
    set_final_var("SRT_WIN_SANDBOXED", "1".to_string());

    vars.sort_by(|a, b| a.0.to_ascii_lowercase().cmp(&b.0.to_ascii_lowercase()));
    let mut block: Vec<u16> = Vec::new();
    for (k, v) in vars {
        if k.contains('\0') || v.contains('\0') || k.contains('=') {
            continue;
        }
        block.extend(OsStr::new(&format!("{k}={v}")).encode_wide());
        block.push(0);
    }
    block.push(0);
    Ok(block)
}

pub fn cmd_exec(opts: &ExecOptions) -> Result<i32, BackendError> {
    let per_exec_holder = if !opts.deny_read.is_empty() || !opts.deny_write.is_empty() {
        let sandbox_user = configured_sandbox_username()?;
        let sandbox_sid = resolve_sandbox_user_sid(&sandbox_user)?;
        let holder = AclHolderOptions {
            holder_pid: std::process::id(),
            sandbox_user_sid: sandbox_sid,
        };
        cmd_acl_stamp(
            &holder,
            &AclStampRequest {
                deny_read: opts.deny_read.clone(),
                deny_write: opts.deny_write.clone(),
            },
        )?;
        Some(holder)
    } else {
        None
    };

    let res = cmd_run_with_mode(&opts.run, true);
    if let Some(holder) = per_exec_holder {
        let _ = cmd_acl_restore(&holder);
    }
    res
}

pub fn cmd_run(opts: &RunOptions) -> Result<i32, BackendError> {
    cmd_run_with_mode(opts, false)
}

fn cmd_run_with_mode(opts: &RunOptions, exec_mode: bool) -> Result<i32, BackendError> {
    let validated = validate_run_options(opts)?;
    let cmdline_w = to_wide_null(&validated.cmdline);
    // P2-5: Use trimmed & sanitized cwd from validate_run_options
    let cwd_w = validated.cwd.as_deref().map(to_wide_null);

    // S2 & R3-P0-1: ALWAYS verify WFP sublayer and outbound block filters are present BEFORE
    // spawning — INCLUDING under `--no-net` (which relies on WFP to block all outbound traffic).
    let persisted = load_wfp_config();
    let sublayer_guid = validated
        .sublayer_guid
        .as_deref()
        .or_else(|| persisted.as_ref().and_then(|c| c.sublayer_guid.as_deref()))
        .unwrap_or(DEFAULT_WFP_SUBLAYER_GUID);
    let (wfp_allows_loopback, wfp_allows_proxy_loopback) = match check_wfp_sublayer_state(sublayer_guid)? {
        WfpCheckState::Installed {
            loopback_permit_present,
            proxy_loopback_permit_present,
        } => (
            loopback_permit_present || persisted.as_ref().is_some_and(|c| c.allow_loopback),
            proxy_loopback_permit_present
                || persisted.as_ref().is_some_and(|c| c.proxy_port_range.is_some()),
        ),
        WfpCheckState::CannotRead => {
            verify_persisted_wfp_for_cannot_read(
                persisted.as_ref().and_then(|c| c.sublayer_guid.as_deref()),
                sublayer_guid,
            )?;
            (
                persisted.as_ref().is_some_and(|c| c.allow_loopback),
                persisted
                    .as_ref()
                    .is_some_and(|c| c.proxy_port_range.is_some()),
            )
        }
        WfpCheckState::Absent | WfpCheckState::Degraded => {
            return Err(BackendError::wfp(
                "WFP sandbox sublayer or outbound block filters are missing/degraded; run 'claude sandbox install' as administrator",
            ));
        }
    };
    // S2 & R1-C2: Fail closed if caller requested `--no-allow-loopback` while WFP allows loopback,
    // or if an explicit `--no-net` installation still has persistent loopback/proxy-range filters.
    let installed_no_net = persisted.as_ref().is_some_and(|c| c.no_net);
    enforce_loopback_policy_match(opts.allow_loopback, wfp_allows_loopback)?;
    enforce_no_net_wfp_policy(
        installed_no_net,
        wfp_allows_loopback,
        wfp_allows_proxy_loopback,
    )?;

    // P0-4: Retrieve sandbox user credential from Windows Credential Manager and fail closed
    // if missing or if LogonUserW fails (NEVER fall back to OpenProcessToken(GetCurrentProcess())).
    let sandbox_user = configured_sandbox_username()?;
    let base_token = logon_sandbox_user(&sandbox_user)?;

    unsafe {
        let restricted_token = create_sandbox_restricted_token(base_token.0)?;

        let job = CreateJobObjectW(ptr::null(), ptr::null());
        if job.is_null() {
            return Err(BackendError::runtime(format!(
                "CreateJobObjectW failed with error {}",
                GetLastError()
            )));
        }
        let _job_guard = OwnedHandle(job);

        let mut ext: JobObjectExtendedLimitInformation = std::mem::zeroed();
        ext.basic_limit_information.limit_flags =
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
        ext.basic_limit_information.active_process_limit = 64;
        if SetInformationJobObject(
            job,
            JOB_OBJECT_EXTENDED_LIMIT_INFORMATION,
            &ext as *const _ as *const c_void,
            std::mem::size_of::<JobObjectExtendedLimitInformation>() as Dword,
        ) == FALSE
        {
            return Err(BackendError::runtime(format!(
                "SetInformationJobObject(ExtendedLimit) failed with error {}",
                GetLastError()
            )));
        }

        let mut ui_flags = JOB_OBJECT_UILIMIT_DESKTOP | JOB_OBJECT_UILIMIT_GLOBALATOMS;
        if opts.block_clipboard_read {
            ui_flags |= JOB_OBJECT_UILIMIT_READCLIPBOARD;
        }
        if opts.block_clipboard_write {
            ui_flags |= JOB_OBJECT_UILIMIT_WRITECLIPBOARD;
        }
        if opts.block_input_injection {
            ui_flags |= JOB_OBJECT_UILIMIT_HANDLES;
        }
        let ui = JobObjectBasicUiRestrictions {
            ui_restrictions_class: ui_flags,
        };
        // P1-11: Fail closed if Job UI restrictions cannot be applied
        if SetInformationJobObject(
            job,
            JOB_OBJECT_BASIC_UI_RESTRICTIONS,
            &ui as *const _ as *const c_void,
            std::mem::size_of::<JobObjectBasicUiRestrictions>() as Dword,
        ) == FALSE
        {
            return Err(BackendError::runtime(format!(
                "SetInformationJobObject(BasicUiRestrictions) failed with error {}",
                GetLastError()
            )));
        }

        let env_block = build_windows_env_block(restricted_token.0, opts, &validated, exec_mode)?;

        // R3-P0-5: Populate StartupInfoW with STARTF_USESTDHANDLES and inheritable stdio handles
        let h_stdin = GetStdHandle(STD_INPUT_HANDLE);
        let h_stdout = GetStdHandle(STD_OUTPUT_HANDLE);
        let h_stderr = GetStdHandle(STD_ERROR_HANDLE);
        for h in [h_stdin, h_stdout, h_stderr] {
            if !h.is_null() && h != INVALID_HANDLE_VALUE {
                let _ = SetHandleInformation(h, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
            }
        }

        let mut si: StartupInfoW = std::mem::zeroed();
        si.cb = std::mem::size_of::<StartupInfoW>() as Dword;
        si.dw_flags = STARTF_USESTDHANDLES;
        si.h_std_input = h_stdin;
        si.h_std_output = h_stdout;
        si.h_std_error = h_stderr;
        let mut pi: ProcessInformation = std::mem::zeroed();

        let mut cmdline_attempt1 = cmdline_w.clone();
        let mut created = CreateProcessAsUserW(
            restricted_token.0,
            ptr::null(),
            cmdline_attempt1.as_mut_ptr(),
            ptr::null(),
            ptr::null(),
            TRUE,
            CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT,
            env_block.as_ptr() as *const c_void,
            cwd_w.as_ref().map_or(ptr::null(), |w| w.as_ptr()),
            &si,
            &mut pi,
        );
        if created == FALSE {
            let first_err = GetLastError();
            if first_err == ERROR_PRIVILEGE_NOT_HELD {
                // Desktop sessions lack SE_ASSIGNPRIMARYTOKEN_NAME; try CreateProcessWithTokenW
                // first (preserves the restricted Low-IL token when SE_IMPERSONATE_NAME is held).
                let mut cmdline_attempt2 = cmdline_w.clone();
                created = CreateProcessWithTokenW(
                    restricted_token.0,
                    0,
                    ptr::null(),
                    cmdline_attempt2.as_mut_ptr(),
                    CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT,
                    env_block.as_ptr() as *const c_void,
                    cwd_w.as_ref().map_or(ptr::null(), |w| w.as_ptr()),
                    &si,
                    &mut pi,
                );
                if created == FALSE {
                    let second_err = GetLastError();
                    if second_err == ERROR_PRIVILEGE_NOT_HELD {
                        // E5-P0-2: Non-elevated desktop sessions also lack SE_IMPERSONATE_NAME.
                        // CreateProcessWithLogonW spawns under sandbox_user WITHOUT WRITE_RESTRICTED
                        // or Low IL, so we self-reexec `srt-win.exe --apply-restricted-token` as
                        // sandbox_user; the child owns its token, applies WRITE_RESTRICTED + Low IL
                        // (failing closed on error), and spawns the target via CreateProcessAsUserW.
                        let self_exe = std::env::current_exe().map_err(|e| {
                            BackendError::runtime(format!(
                                "Failed to resolve srt-win executable for --apply-restricted-token re-exec: {e}"
                            ))
                        })?;
                        let self_exe_str =
                            strip_verbatim_prefix_checked(&self_exe.to_string_lossy())
                                .map_err(BackendError::runtime)?
                                .to_string_lossy()
                                .into_owned();
                        let reexec_args = build_self_reexec_restricted_token_args(
                            &opts.program,
                            &opts.args,
                            validated.cwd.as_deref(),
                        );
                        let reexec_cmdline =
                            build_windows_command_line(&self_exe_str, &reexec_args)
                                .map_err(BackendError::validation)?;
                        let self_exe_w = to_wide_null(&self_exe_str);
                        let mut reexec_cmdline_w = to_wide_null(&reexec_cmdline);

                        let mut pass_w = read_sandbox_password(&sandbox_user)?;
                        let user_w = to_wide_null(&sandbox_user);
                        let domain_w = to_wide_null(".");
                        created = CreateProcessWithLogonW(
                            user_w.as_ptr(),
                            domain_w.as_ptr(),
                            pass_w.as_ptr(),
                            LOGON_WITH_PROFILE,
                            self_exe_w.as_ptr(),
                            reexec_cmdline_w.as_mut_ptr(),
                            CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT,
                            env_block.as_ptr() as *const c_void,
                            cwd_w.as_ref().map_or(ptr::null(), |w| w.as_ptr()),
                            &si,
                            &mut pi,
                        );
                        let third_err = if created == FALSE { GetLastError() } else { 0 };
                        zeroize_u16(&mut pass_w);
                        if created == FALSE {
                            return Err(BackendError::runtime(format!(
                                "CreateProcessWithLogonW (--apply-restricted-token re-exec) failed with error {third_err} (after CreateProcessWithTokenW ERROR_PRIVILEGE_NOT_HELD); ensure Secondary Logon (seclogon) is running"
                            )));
                        }
                    } else {
                        return Err(BackendError::runtime(format!(
                            "CreateProcessWithTokenW fallback failed with error {second_err} (after CreateProcessAsUserW ERROR_PRIVILEGE_NOT_HELD); ensure Secondary Logon (seclogon) is running"
                        )));
                    }
                }
            } else {
                return Err(BackendError::runtime(format!(
                    "CreateProcessAsUserW failed with error {first_err}"
                )));
            }
        }

        let _proc_guard = OwnedHandle(pi.h_process);
        let _thread_guard = OwnedHandle(pi.h_thread);

        // P0-8: Terminate suspended child immediately if job assignment or resume fails
        if AssignProcessToJobObject(job, pi.h_process) == FALSE {
            let err = GetLastError();
            let _ = TerminateProcess(pi.h_process, 1);
            return Err(BackendError::runtime(format!(
                "AssignProcessToJobObject failed with error {err}"
            )));
        }

        if ResumeThread(pi.h_thread) == Dword::MAX {
            let err = GetLastError();
            let _ = TerminateProcess(pi.h_process, 1);
            return Err(BackendError::runtime(format!(
                "ResumeThread failed with error {err}"
            )));
        }

        WaitForSingleObject(pi.h_process, INFINITE);
        let mut exit_code: Dword = 1;
        GetExitCodeProcess(pi.h_process, &mut exit_code);
        Ok(exit_code as i32)
    }
}

/// E5-P0-2: Self-reexec helper running as `sandbox_user`. Opens its own primary process
/// token, creates a `DISABLE_MAX_PRIVILEGE | WRITE_RESTRICTED` + Low IL (`S-1-16-4096`)
/// restricted token (failing closed if creation fails — NEVER runs unrestricted), and
/// spawns `<program> <args...>` via `CreateProcessAsUserW` (which requires no elevated
/// privilege when spawning with a restricted derivation of the caller's own token).
pub fn cmd_apply_restricted_token(
    opts: &ApplyRestrictedTokenOptions,
) -> Result<i32, BackendError> {
    let (cmdline, cwd) = validate_apply_restricted_token_options(opts)?;
    let cmdline_w = to_wide_null(&cmdline);
    let cwd_w = cwd.as_deref().map(to_wide_null);

    unsafe {
        let mut proc_token: Handle = ptr::null_mut();
        if OpenProcessToken(
            GetCurrentProcess(),
            TOKEN_ASSIGN_PRIMARY | TOKEN_DUPLICATE | TOKEN_QUERY | TOKEN_ADJUST_DEFAULT,
            &mut proc_token,
        ) == FALSE
            || proc_token.is_null()
        {
            return Err(BackendError::runtime(format!(
                "OpenProcessToken(GetCurrentProcess) failed in --apply-restricted-token mode with error {}",
                GetLastError()
            )));
        }
        let proc_token_guard = OwnedHandle(proc_token);
        let restricted_token = create_sandbox_restricted_token(proc_token_guard.0)?;

        let h_stdin = GetStdHandle(STD_INPUT_HANDLE);
        let h_stdout = GetStdHandle(STD_OUTPUT_HANDLE);
        let h_stderr = GetStdHandle(STD_ERROR_HANDLE);
        for h in [h_stdin, h_stdout, h_stderr] {
            if !h.is_null() && h != INVALID_HANDLE_VALUE {
                let _ = SetHandleInformation(h, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
            }
        }

        let mut si: StartupInfoW = std::mem::zeroed();
        si.cb = std::mem::size_of::<StartupInfoW>() as Dword;
        si.dw_flags = STARTF_USESTDHANDLES;
        si.h_std_input = h_stdin;
        si.h_std_output = h_stdout;
        si.h_std_error = h_stderr;
        let mut pi: ProcessInformation = std::mem::zeroed();

        let mut cmdline_attempt = cmdline_w.clone();
        let created = CreateProcessAsUserW(
            restricted_token.0,
            ptr::null(),
            cmdline_attempt.as_mut_ptr(),
            ptr::null(),
            ptr::null(),
            TRUE,
            0,
            ptr::null(),
            cwd_w.as_ref().map_or(ptr::null(), |w| w.as_ptr()),
            &si,
            &mut pi,
        );
        if created == FALSE {
            return Err(BackendError::runtime(format!(
                "CreateProcessAsUserW failed in --apply-restricted-token mode with error {}",
                GetLastError()
            )));
        }

        let _proc_guard = OwnedHandle(pi.h_process);
        let _thread_guard = OwnedHandle(pi.h_thread);
        WaitForSingleObject(pi.h_process, INFINITE);
        let mut exit_code: Dword = 1;
        GetExitCodeProcess(pi.h_process, &mut exit_code);
        Ok(exit_code as i32)
    }
}

pub fn cmd_probe_mxc() -> Result<MxcProbeResponse, BackendError> {
    let ui_ok = probe_job_ui_isolation();
    let wrt_ok = check_write_restricted_token_supported();
    let tier = if ui_ok && wrt_ok {
        "job-restricted".to_string()
    } else {
        "none".to_string()
    };
    Ok(MxcProbeResponse {
        tier,
        needs_dacl_augmentation: true,
        probes: MxcProbes {
            base_container_supports_deny_paths: wrt_ok,
            base_container_supports_identityless_loopback_proxy: wrt_ok,
            base_container_supports_ingress_host_loopback_allow: wrt_ok,
            ui_capabilities: MxcUiCapabilities {
                can_block_clipboard_read: ui_ok,
                can_block_clipboard_write: ui_ok,
                can_block_input_injection: ui_ok,
            },
        },
        error: if ui_ok && wrt_ok {
            None
        } else {
            Some("Win32 restricted token or JobObject UI isolation unavailable".to_string())
        },
    })
}
