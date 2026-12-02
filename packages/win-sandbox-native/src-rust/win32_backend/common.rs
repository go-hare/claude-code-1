use crate::protocol::{json_escape_string, parse_json, AclPathOutcome, DeniesRequest, JsonValue};
use crate::security::{
    build_windows_command_line, reject_batch_script_program, sanitize_path, validate_guid,
    validate_probe_target, validate_proxy_port, validate_proxy_port_range, validate_proxy_url,
    validate_sandbox_username, validate_windows_sid, DEFAULT_PROXY_PORT_END,
    DEFAULT_PROXY_PORT_START, DEFAULT_SANDBOX_USERNAME, DEFAULT_WFP_SUBLAYER_GUID,
    EXIT_INSTALL_CONFLICT, EXIT_RUNTIME_ERROR, EXIT_UAC_CANCELLED, EXIT_VALIDATION, EXIT_WFP_ERROR,
};
use std::collections::{BTreeMap, BTreeSet};

/// Canonical `%ProgramData%` subdirectory name aligned with `@anthropic-ai/sandbox-runtime`.
#[cfg_attr(not(windows), allow(dead_code))]
pub const CANONICAL_STATE_DIR_NAME: &str = "sandbox-runtime";

/// Canonical Windows account comment stamped on sandbox accounts created by `srt-win install`.
#[cfg_attr(not(windows), allow(dead_code))]
pub const SANDBOX_ACCOUNT_COMMENT: &str = "Claude Code isolated sandbox account";

/// Comprehensive NTFS deny-write permission mask preventing modification, deletion,
/// child deletion, rename, DACL tampering, and ownership takeover on protected targets
/// using granular write-only rights (without `(W)` which includes `SYNCHRONIZE` and blocks reads).
#[cfg_attr(not(windows), allow(dead_code))]
pub const DENY_WRITE_PERM: &str = "(WD,AD,WEA,WA,DE,DC,WDAC,WO)";

/// Schema version for persisted `denies.json`.
/// Version 4 adds NTFS file identity fingerprints (`volume_serial:file_index_hi:file_index_lo`)
/// alongside granular `DENY_WRITE_PERM` and Low integrity labels so atomic file replacements
/// cannot bypass deny ACE re-application via stale path cache entries.
pub const DENIES_SCHEMA_VERSION: u64 = 4;

/// Winsock `WSAEACCES` (10013) — returned when a WFP ALE_AUTH_CONNECT block filter rejects connect().
#[cfg_attr(not(windows), allow(dead_code))]
pub const WSAEACCES: i32 = 10013;

/// Windows `USER_PRIV_USER` (1) — standard non-admin local user privilege level.
#[cfg_attr(not(windows), allow(dead_code))]
pub const USER_PRIV_USER_LEVEL: u32 = 1;
/// Windows `UF_PASSWD_CANT_CHANGE` (0x0040).
#[cfg_attr(not(windows), allow(dead_code))]
pub const UF_PASSWD_CANT_CHANGE_FLAG: u32 = 0x0040;
/// Windows `UF_DONT_EXPIRE_PASSWD` (0x0001_0000).
#[cfg_attr(not(windows), allow(dead_code))]
pub const UF_DONT_EXPIRE_PASSWD_FLAG: u32 = 0x0001_0000;

#[derive(Debug, Clone)]
pub struct BackendError {
    pub exit_code: i32,
    pub message: String,
}

impl BackendError {
    pub fn validation(message: impl Into<String>) -> Self {
        Self {
            exit_code: EXIT_VALIDATION,
            message: message.into(),
        }
    }

    pub fn runtime(message: impl Into<String>) -> Self {
        Self {
            exit_code: EXIT_RUNTIME_ERROR,
            message: message.into(),
        }
    }

    #[cfg_attr(not(windows), allow(dead_code))]
    pub fn uac_cancelled(message: impl Into<String>) -> Self {
        Self {
            exit_code: EXIT_UAC_CANCELLED,
            message: message.into(),
        }
    }

    pub fn wfp(message: impl Into<String>) -> Self {
        Self {
            exit_code: EXIT_WFP_ERROR,
            message: message.into(),
        }
    }

    pub fn install_conflict(message: impl Into<String>) -> Self {
        Self {
            exit_code: EXIT_INSTALL_CONFLICT,
            message: message.into(),
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct StatusOptions {
    pub sublayer_guid: Option<String>,
}

#[derive(Debug, Clone)]
pub struct InstallOptions {
    pub sandbox_user: String,
    pub sandbox_user_explicit: bool,
    pub real_user_sid: Option<String>,
    pub sublayer_guid: String,
    pub proxy_port_range: [u16; 2],
    pub proxy_port_range_explicit: bool,
    pub allow_loopback: bool,
    pub no_net: bool,
    pub force: bool,
    pub uac_child: bool,
}

impl Default for InstallOptions {
    fn default() -> Self {
        Self {
            sandbox_user: DEFAULT_SANDBOX_USERNAME.to_string(),
            sandbox_user_explicit: false,
            real_user_sid: None,
            sublayer_guid: DEFAULT_WFP_SUBLAYER_GUID.to_string(),
            proxy_port_range: [DEFAULT_PROXY_PORT_START, DEFAULT_PROXY_PORT_END],
            proxy_port_range_explicit: false,
            allow_loopback: true,
            no_net: false,
            force: false,
            uac_child: false,
        }
    }
}

#[derive(Debug, Clone)]
pub struct UninstallOptions {
    pub sandbox_user: String,
    pub sublayer_guid: String,
    pub keep_user: bool,
    pub uac_child: bool,
}

impl Default for UninstallOptions {
    fn default() -> Self {
        Self {
            sandbox_user: DEFAULT_SANDBOX_USERNAME.to_string(),
            sublayer_guid: DEFAULT_WFP_SUBLAYER_GUID.to_string(),
            keep_user: false,
            uac_child: false,
        }
    }
}

#[derive(Debug, Clone)]
pub struct AclHolderOptions {
    pub holder_pid: u32,
    pub sandbox_user_sid: String,
}

#[derive(Debug, Clone)]
pub struct ExecOptions {
    pub run: RunOptions,
    #[allow(dead_code)]
    pub quiet: bool,
    pub deny_read: Vec<String>,
    pub deny_write: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct WfpVerifyOptions {
    pub target: String,
}

impl Default for WfpVerifyOptions {
    fn default() -> Self {
        Self {
            target: "1.1.1.1:443".to_string(),
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct ProfileForgetOptions {
    pub sid: Option<String>,
}

#[derive(Debug, Clone)]
pub struct RunOptions {
    pub program: String,
    pub args: Vec<String>,
    pub cwd: Option<String>,
    pub proxy_port: Option<u16>,
    pub http_proxy: Option<String>,
    pub https_proxy: Option<String>,
    pub sublayer_guid: Option<String>,
    pub no_net: bool,
    pub extra_env: Vec<(String, String)>,
    pub allow_loopback: bool,
    pub block_clipboard_read: bool,
    pub block_clipboard_write: bool,
    pub block_input_injection: bool,
}

#[derive(Debug, Clone)]
pub struct ApplyRestrictedTokenOptions {
    pub program: String,
    pub args: Vec<String>,
    pub cwd: Option<String>,
}

pub fn validate_apply_restricted_token_options(
    opts: &ApplyRestrictedTokenOptions,
) -> Result<(String, Option<String>), BackendError> {
    reject_batch_script_program(&opts.program).map_err(BackendError::validation)?;
    let cwd = match opts.cwd.as_deref() {
        Some(raw_cwd) => Some(sanitize_path(raw_cwd).map_err(BackendError::validation)?),
        None => None,
    };
    let cmdline =
        build_windows_command_line(&opts.program, &opts.args).map_err(BackendError::validation)?;
    Ok((cmdline, cwd))
}

/// Builds argv for self-reexec under `CreateProcessWithLogonW` so the `sandbox_user`
/// child applies `DISABLE_MAX_PRIVILEGE | WRITE_RESTRICTED` + Low IL (`S-1-16-4096`)
/// to its own primary token before spawning the target program via `CreateProcessAsUserW`.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn build_self_reexec_restricted_token_args(
    program: &str,
    args: &[String],
    cwd: Option<&str>,
) -> Vec<String> {
    let mut out = vec!["--apply-restricted-token".to_string()];
    if let Some(dir) = cwd {
        out.push("--cwd".to_string());
        out.push(dir.to_string());
    }
    out.push("--".to_string());
    out.push(program.to_string());
    out.extend(args.iter().cloned());
    out
}

pub fn validate_status_options(opts: &StatusOptions) -> Result<(), BackendError> {
    if let Some(ref guid) = opts.sublayer_guid {
        validate_guid(guid).map_err(BackendError::validation)?;
    }
    Ok(())
}

pub fn validate_install_options(opts: &InstallOptions) -> Result<(), BackendError> {
    validate_sandbox_username(&opts.sandbox_user).map_err(BackendError::validation)?;
    if let Some(ref sid) = opts.real_user_sid {
        validate_windows_sid(sid).map_err(BackendError::validation)?;
    }
    validate_guid(&opts.sublayer_guid).map_err(BackendError::validation)?;
    validate_proxy_port_range(opts.proxy_port_range[0], opts.proxy_port_range[1])
        .map_err(BackendError::validation)?;
    Ok(())
}

pub fn validate_uninstall_options(opts: &UninstallOptions) -> Result<(), BackendError> {
    validate_sandbox_username(&opts.sandbox_user).map_err(BackendError::validation)?;
    validate_guid(&opts.sublayer_guid).map_err(BackendError::validation)?;
    Ok(())
}

pub fn validate_wfp_verify_options(opts: &WfpVerifyOptions) -> Result<(), BackendError> {
    validate_probe_target(&opts.target).map_err(BackendError::validation)?;
    Ok(())
}

pub fn validate_profile_forget_options(opts: &ProfileForgetOptions) -> Result<(), BackendError> {
    if let Some(ref sid) = opts.sid {
        validate_windows_sid(sid).map_err(BackendError::validation)?;
    }
    Ok(())
}

pub fn validate_denies_request(req: &DeniesRequest) -> Result<(), BackendError> {
    if let Some(ref sid) = req.sid {
        validate_windows_sid(sid).map_err(BackendError::validation)?;
    }
    for p in &req.deny_read {
        sanitize_path(p).map_err(BackendError::validation)?;
    }
    for p in &req.deny_write {
        sanitize_path(p).map_err(BackendError::validation)?;
    }
    for p in &req.allow_write {
        sanitize_path(p).map_err(BackendError::validation)?;
    }
    Ok(())
}

#[derive(Debug, Clone)]
pub struct ValidatedRunOptions {
    #[cfg_attr(not(windows), allow(dead_code))]
    pub cmdline: String,
    pub cwd: Option<String>,
    pub http_proxy: Option<String>,
    pub https_proxy: Option<String>,
    #[cfg_attr(not(windows), allow(dead_code))]
    pub sublayer_guid: Option<String>,
}

pub fn validate_run_options(opts: &RunOptions) -> Result<ValidatedRunOptions, BackendError> {
    reject_batch_script_program(&opts.program).map_err(BackendError::validation)?;
    if let Some(port) = opts.proxy_port {
        validate_proxy_port(port).map_err(BackendError::validation)?;
    }
    if let Some(ref guid) = opts.sublayer_guid {
        validate_guid(guid).map_err(BackendError::validation)?;
    }
    let cwd = match opts.cwd.as_deref() {
        Some(raw_cwd) => Some(sanitize_path(raw_cwd).map_err(BackendError::validation)?),
        None => None,
    };
    let explicit_http = match opts.http_proxy.as_deref() {
        Some(raw) => Some(validate_proxy_url(raw).map_err(BackendError::validation)?),
        None => None,
    };
    let explicit_https = match opts.https_proxy.as_deref() {
        Some(raw) => Some(validate_proxy_url(raw).map_err(BackendError::validation)?),
        None => None,
    };
    for (k, v) in &opts.extra_env {
        if k.is_empty()
            || k.contains('=')
            || k.contains('\0')
            || k.contains('\r')
            || k.contains('\n')
            || v.contains('\0')
        {
            return Err(BackendError::validation(format!(
                "Invalid environment override key '{k}'"
            )));
        }
    }
    let default_url = opts
        .proxy_port
        .map(|port| format!("http://127.0.0.1:{port}"));
    let http_proxy = explicit_http.or_else(|| default_url.clone());
    let https_proxy = explicit_https.or(default_url);
    let cmdline =
        build_windows_command_line(&opts.program, &opts.args).map_err(BackendError::validation)?;
    Ok(ValidatedRunOptions {
        cmdline,
        cwd,
        http_proxy,
        https_proxy,
        sublayer_guid: opts.sublayer_guid.clone(),
    })
}

/// Validates `target_sid` and explicitly refuses if it matches the real human user's
/// `current_sid`, preventing sandbox ACL operations from locking out the active user.
pub fn ensure_not_current_user_sid(
    target_sid: &str,
    current_sid: Option<&str>,
) -> Result<(), BackendError> {
    validate_windows_sid(target_sid).map_err(BackendError::validation)?;
    if let Some(cur) = current_sid {
        if target_sid.eq_ignore_ascii_case(cur) {
            return Err(BackendError::validation(format!(
                "Refusing to apply sandbox ACL operation to current user SID '{target_sid}'"
            )));
        }
    }
    Ok(())
}

/// S1: Verifies that an existing Windows local account truly belongs to the Claude Code
/// sandbox before resetting its password (`NetUserSetInfo(1003)`) or deleting it (`NetUserDel`).
/// Fails closed if the account is an Administrator, belongs to a privileged local group,
/// or lacks the Claude Code sandbox account marker/flags.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn validate_existing_sandbox_account_metadata(
    username: &str,
    priv_level: u32,
    flags: u32,
    comment: &str,
    is_privileged_group_member: bool,
) -> Result<(), BackendError> {
    if is_privileged_group_member {
        return Err(BackendError::validation(format!(
            "Refusing to overwrite or manage existing account '{username}': account is a member of Administrators or another privileged local group"
        )));
    }
    if priv_level != USER_PRIV_USER_LEVEL {
        return Err(BackendError::validation(format!(
            "Refusing to overwrite or manage existing account '{username}': privilege level {priv_level} is not a standard user account"
        )));
    }
    if comment.trim() != SANDBOX_ACCOUNT_COMMENT {
        return Err(BackendError::validation(format!(
            "Refusing to overwrite or manage existing non-sandbox account '{username}': account comment does not match expected sandbox marker"
        )));
    }
    let required_flags = UF_PASSWD_CANT_CHANGE_FLAG | UF_DONT_EXPIRE_PASSWD_FLAG;
    if (flags & required_flags) != required_flags {
        return Err(BackendError::validation(format!(
            "Refusing to overwrite or manage existing account '{username}': account flags (0x{flags:08x}) do not match a provisioned sandbox account"
        )));
    }
    Ok(())
}

/// S2: Verifies persisted WFP install metadata when `FwpmEngineOpen0`/`FwpmSubLayerGetByKey0`
/// returns `ERROR_ACCESS_DENIED` (`CannotRead`), requiring a persisted `sublayer_guid` that
/// matches the requested `sublayer_guid` instead of merely checking `persisted.is_some()`.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn verify_persisted_wfp_for_cannot_read(
    persisted_sublayer_guid: Option<&str>,
    requested_sublayer_guid: &str,
) -> Result<(), BackendError> {
    let Some(saved_guid) = persisted_sublayer_guid else {
        return Err(BackendError::wfp(
            "Unable to verify WFP sandbox sublayer/filters (cannot-read and no persisted sublayer GUID); run 'claude sandbox install' as administrator",
        ));
    };
    if !saved_guid.eq_ignore_ascii_case(requested_sublayer_guid) {
        return Err(BackendError::wfp(format!(
            "Unable to verify WFP sandbox sublayer '{requested_sublayer_guid}' (cannot-read and persisted sublayer GUID '{saved_guid}' does not match); run 'claude sandbox install' as administrator"
        )));
    }
    Ok(())
}

/// S2: Fails closed when the caller explicitly requested `--no-allow-loopback` while
/// persistent WFP filters currently allow arbitrary loopback connections.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn enforce_loopback_policy_match(
    requested_allow_loopback: bool,
    wfp_allows_loopback: bool,
) -> Result<(), BackendError> {
    if !requested_allow_loopback && wfp_allows_loopback {
        return Err(BackendError::wfp(
            "WFP currently permits loopback connections (allowLoopback=true), which conflicts with --no-allow-loopback; run 'claude sandbox install' with local connections disabled as administrator",
        ));
    }
    Ok(())
}

/// Canonical Windows Credential Manager target name for the sandbox user credential.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn cred_target_name(username: &str) -> String {
    format!("ClaudeSandboxRuntime/{username}")
}

/// Formats an `icacls` permission argument, applying `(OI)(CI)` inheritance flags
/// only for directories and omitting them for regular files.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn icacls_perm_arg(sid_arg: &str, perm: &str, is_dir: bool) -> String {
    if is_dir {
        format!("{sid_arg}:(OI)(CI){perm}")
    } else {
        format!("{sid_arg}:{perm}")
    }
}

/// Formats an `icacls /setintegritylevel` argument, applying `(OI)(CI)` inheritance
/// flags for directories so Low-IL restricted tokens can write into `allow_write`
/// roots without MIC `NO_WRITE_UP` denial and Medium IL is restored on revoke/uninstall.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn icacls_integrity_label_arg(level: &str, is_dir: bool) -> String {
    if is_dir {
        format!("(OI)(CI){level}")
    } else {
        level.to_string()
    }
}

/// H1: Windows Mandatory Integrity Level RID (`S-1-16-4096` = Low).
#[cfg_attr(not(windows), allow(dead_code))]
pub const SECURITY_MANDATORY_LOW_IL_RID: u32 = 0x0000_1000;
/// M5: Windows `INHERIT_ONLY_ACE` flag (0x08).
#[cfg_attr(not(windows), allow(dead_code))]
pub const WIN_INHERIT_ONLY_ACE_FLAG: u8 = 0x08;
#[cfg_attr(not(windows), allow(dead_code))]
pub const WIN_OBJECT_INHERIT_ACE_FLAG: u8 = 0x01;
#[cfg_attr(not(windows), allow(dead_code))]
pub const WIN_CONTAINER_INHERIT_ACE_FLAG: u8 = 0x02;

/// H1: Builds `icacls.exe` arguments to harden `%ProgramData%\sandbox-runtime` so ONLY
/// `SYSTEM` and `Administrators` have Full Control (write/DACL/owner) while the validated
/// non-elevated real user SID receives strictly read-only `(OI)(CI)RX` access (preventing
/// non-elevated tampering with `wfp-config.json` or directory ACLs).
#[cfg_attr(not(windows), allow(dead_code))]
pub fn build_state_dir_icacls_args(dir: &str, real_user_sid: Option<&str>) -> Vec<String> {
    let mut args = vec![
        dir.to_string(),
        "/inheritance:r".to_string(),
        "/grant:r".to_string(),
        "*S-1-5-18:(OI)(CI)F".to_string(),
        "/grant:r".to_string(),
        "*S-1-5-32-544:(OI)(CI)F".to_string(),
    ];
    if let Some(sid) = real_user_sid {
        if validate_windows_sid(sid).is_ok() {
            args.push("/grant:r".to_string());
            args.push(format!("*{sid}:(OI)(CI)RX"));
        }
    }
    args
}

/// H1: Builds `icacls.exe` arguments for the dedicated `denies` subdirectory so the
/// validated real user SID can maintain `denies.json` with Modify `(OI)(CI)M` ONLY
/// (never Full Control / `WRITE_DAC` / `WRITE_OWNER`), while `SYSTEM` & `Administrators`
/// own the directory and retain Full Control.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn build_denies_subdir_icacls_args(dir: &str, real_user_sid: Option<&str>) -> Vec<String> {
    let mut args = vec![
        dir.to_string(),
        "/inheritance:r".to_string(),
        "/grant:r".to_string(),
        "*S-1-5-18:(OI)(CI)F".to_string(),
        "/grant:r".to_string(),
        "*S-1-5-32-544:(OI)(CI)F".to_string(),
    ];
    if let Some(sid) = real_user_sid {
        if validate_windows_sid(sid).is_ok() {
            args.push("/grant:r".to_string());
            args.push(format!("*{sid}:(OI)(CI)M"));
        }
    }
    args
}

/// H1: Returns true if `owner_sid` is an elevated/system owner (`SYSTEM`, `Administrators`,
/// `LocalService`, `NetworkService`, or `NT SERVICE\*` including `TrustedInstaller`).
#[cfg_attr(not(windows), allow(dead_code))]
pub fn is_privileged_owner_sid(owner_sid: &str) -> bool {
    let lower = owner_sid.trim().to_ascii_lowercase();
    lower == "s-1-5-18"
        || lower == "s-1-5-19"
        || lower == "s-1-5-20"
        || lower == "s-1-5-32-544"
        || lower.starts_with("s-1-5-80-")
}

/// R1-H2: Returns `true` iff `owner_sid` is eligible for Low-IL lowering and subsequent
/// Low->Medium restoration: must NOT be a privileged/system SID (e.g. Administrators
/// `S-1-5-32-544`, SYSTEM `S-1-5-18`, TrustedInstaller `S-1-5-80-*`) and must match a
/// trusted non-empty `expected_owner_sid` (fail-closed when `expected_owner_sid` is `None`).
#[cfg_attr(not(windows), allow(dead_code))]
pub fn is_owner_sid_eligible_for_low_il(
    owner_sid: &str,
    expected_owner_sid: Option<&str>,
) -> bool {
    let trimmed = owner_sid.trim();
    if trimmed.is_empty() || is_privileged_owner_sid(trimmed) {
        return false;
    }
    match expected_owner_sid {
        Some(expected) => {
            let exp = expected.trim();
            !exp.is_empty() && trimmed.eq_ignore_ascii_case(exp)
        }
        None => false,
    }
}

/// H1: Returns true if `owner_sid` is an acceptable owner of `%ProgramData%\sandbox-runtime`
/// (`SYSTEM` `S-1-5-18` or `Administrators` `S-1-5-32-544`).
#[cfg_attr(not(windows), allow(dead_code))]
pub fn is_trusted_state_dir_owner_sid(owner_sid: &str) -> bool {
    let lower = owner_sid.trim().to_ascii_lowercase();
    lower == "s-1-5-18" || lower == "s-1-5-32-544"
}

/// H1: Parses a Windows Mandatory Integrity Label SID (`S-1-16-<rid>`) into its numeric RID.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn parse_mandatory_label_sid_rid(sid: &str) -> Option<u32> {
    let rid_str = sid
        .trim()
        .strip_prefix("S-1-16-")
        .or_else(|| sid.trim().strip_prefix("s-1-16-"))?;
    if rid_str.is_empty() || !rid_str.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    rid_str.parse::<u32>().ok()
}

/// H1: Only objects whose current live mandatory integrity level is explicitly `Low`
/// (`S-1-16-4096`) may be raised back to `Medium` (`S-1-16-8192`). High, System,
/// ProtectedProcess, Medium, and unlabeled objects are NEVER downgraded.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn is_integrity_level_eligible_for_medium_restore(current_il_rid: Option<u32>) -> bool {
    current_il_rid == Some(SECURITY_MANDATORY_LOW_IL_RID)
}

/// H1: Rejects OS-critical Windows directories (`<Drive>:\`, `Windows`, `Program Files`,
/// `Program Files (x86)`, `ProgramData\sandbox-runtime`, `ProgramData\Microsoft`) from
/// elevated integrity-level or allow-grant restoration driven by `denies.json`.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn is_protected_system_path_for_il_restore(path: &str) -> bool {
    let norm = normalize_windows_path_key(path);
    // Reject bare drive roots like `c:\`
    if norm.len() <= 3 {
        return true;
    }
    // Extract path after `<drive>:\`
    let after_drive = match norm.as_bytes() {
        [b, b':', b'\\', ..] if b.is_ascii_alphabetic() => &norm[3..],
        _ => return true,
    };
    const PROTECTED_PREFIXES: &[&str] = &[
        "windows",
        "program files",
        "program files (x86)",
        "programdata\\sandbox-runtime",
        "programdata\\microsoft",
        "system volume information",
    ];
    PROTECTED_PREFIXES.iter().any(|prefix| {
        after_drive == *prefix
            || after_drive
                .strip_prefix(prefix)
                .is_some_and(|rest| rest.starts_with('\\'))
    })
}

/// M5: Verifies an `ACCESS_DENIED_ACE` header's flags apply directly to the target object
/// (rejecting `INHERIT_ONLY_ACE` which applies only to future children, never the directory itself).
#[cfg_attr(not(windows), allow(dead_code))]
pub fn deny_ace_applies_to_target(ace_flags: u8, is_dir: bool) -> bool {
    if (ace_flags & WIN_INHERIT_ONLY_ACE_FLAG) != 0 {
        return false;
    }
    if is_dir {
        let required = WIN_OBJECT_INHERIT_ACE_FLAG | WIN_CONTAINER_INHERIT_ACE_FLAG;
        (ace_flags & required) == required
    } else {
        true
    }
}

/// R1-C2: Determines whether persistent WFP filters 3 & 4 (narrow TCP-only loopback
/// proxy-port permit, defaulting to 60080-60089) should be installed during `srt-win install`.
/// - Keep narrow TCP-only proxy-range filters 3 & 4 installed unless `--no-net` is explicitly
///   passed to `srt-win install`, so default `--no-allow-loopback` installs still permit
///   proxied egress through Claude Code's local HTTP/HTTPS proxy while blocking all other
///   loopback ports (filters 5 & 6 omitted).
pub fn should_install_proxy_loopback_filters(
    _allow_loopback: bool,
    no_net: bool,
    _proxy_port_range_explicit: bool,
) -> bool {
    !no_net
}

/// R1-C2: Fails closed when an explicit `--no-net` installation (`installed_no_net == true`)
/// still has persistent loopback (5 & 6) or proxy-range (3 & 4) WFP permit filters active.
/// Per-command `--no-net` (e.g. when no proxy port is active for a single command) strips
/// proxy env vars without demanding Admin-level uninstall of filters 3 & 4 on normal
/// proxy-installed machines.
pub fn enforce_no_net_wfp_policy(
    installed_no_net: bool,
    wfp_allows_loopback: bool,
    wfp_allows_proxy_loopback: bool,
) -> Result<(), BackendError> {
    if installed_no_net && (wfp_allows_loopback || wfp_allows_proxy_loopback) {
        return Err(BackendError::wfp(
            "WFP persistent loopback or proxy-range permit filters are installed despite '--no-net' installation; re-run 'srt-win install --no-net' as administrator",
        ));
    }
    Ok(())
}

/// Normalizes a Windows path for case-insensitive key comparisons (`\` separators,
/// ASCII-lowercased, trailing backslash trimmed except for drive roots like `c:\`).
pub fn normalize_windows_path_key(path: &str) -> String {
    let mut norm = path.replace('/', "\\").to_ascii_lowercase();
    while norm.len() > 3 && norm.ends_with('\\') {
        norm.pop();
    }
    norm
}

/// Builds a normalized tracked-ACL key (`R:<lower>`, `W:<lower>`, or `A:<lower>`).
pub fn normalize_tracked_acl_key(prefix: char, path: &str) -> String {
    format!("{prefix}:{}", normalize_windows_path_key(path))
}

/// Checks whether `target` is equal to or strictly inside any `allow_write` root
/// using case-insensitive segment-boundary matching (so `C:\work2` is NOT under `C:\work`).
#[cfg_attr(not(windows), allow(dead_code))]
pub fn find_matching_allow_write_root<'a>(
    target: &str,
    allow_writes: &'a [String],
) -> Option<&'a str> {
    let target_norm = normalize_windows_path_key(target);
    for root in allow_writes {
        let root_norm = normalize_windows_path_key(root);
        if target_norm == root_norm {
            return Some(root.as_str());
        }
        let prefix_with_sep = if root_norm.ends_with('\\') {
            root_norm
        } else {
            format!("{root_norm}\\")
        };
        if target_norm.starts_with(&prefix_with_sep) {
            return Some(root.as_str());
        }
    }
    None
}

/// Persisted `denies.json` payload with schema version and file identity tracking.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(not(windows), allow(dead_code))]
pub struct TrackedDeniesFile {
    pub schema_version: u64,
    pub entries: BTreeMap<String, String>,
    pub identities: BTreeMap<String, String>,
}

/// Parses tracked ACL entries, file identities, and schema version from `denies.json`.
/// Supports:
/// - v4 versioned object: `{ "schema_version": 4, "entries": { ... }, "identities": { ... } }`
/// - v2/v3 versioned object: `{ "schema_version": 2|3, "entries": { ... } }`
/// - legacy v1 flat object: `{ "R:c:\\...": "C:\\..." }` -> `schema_version = 1`
/// - legacy array format: `["R:C:\\..."]` -> `schema_version = 1`
#[cfg_attr(not(windows), allow(dead_code))]
pub fn parse_tracked_denies_file(raw: &str) -> TrackedDeniesFile {
    let Ok(val) = parse_json(raw) else {
        return TrackedDeniesFile {
            schema_version: DENIES_SCHEMA_VERSION,
            entries: BTreeMap::new(),
            identities: BTreeMap::new(),
        };
    };
    let mut map = BTreeMap::new();
    let mut identities = BTreeMap::new();
    if let Some(obj) = val.as_object() {
        if let (Some(ver_val), Some(entries_val)) =
            (obj.get("schema_version"), obj.get("entries"))
        {
            if let (Some(schema_version), Some(entries_obj)) =
                (ver_val.as_u64(), entries_val.as_object())
            {
                for (k, v) in entries_obj {
                    if let Some(orig) = v.as_str() {
                        if let Some((prefix, _)) = k.split_once(':') {
                            if let Some(ch) = prefix.chars().next() {
                                if prefix.len() == 1 && matches!(ch, 'R' | 'W' | 'A') {
                                    map.insert(
                                        normalize_tracked_acl_key(ch, orig),
                                        orig.to_string(),
                                    );
                                }
                            }
                        }
                    }
                }
                if let Some(ids_obj) = obj.get("identities").and_then(|v| v.as_object()) {
                    for (k, v) in ids_obj {
                        if let Some(id_str) = v.as_str() {
                            if let Some((prefix, rest)) = k.split_once(':') {
                                if let Some(ch) = prefix.chars().next() {
                                    if prefix.len() == 1 && matches!(ch, 'R' | 'W' | 'A') {
                                        identities.insert(
                                            normalize_tracked_acl_key(ch, rest),
                                            id_str.to_string(),
                                        );
                                    }
                                }
                            }
                        }
                    }
                }
                return TrackedDeniesFile {
                    schema_version,
                    entries: map,
                    identities,
                };
            }
        }
        // Legacy flat object format (v1)
        for (k, v) in obj {
            if let Some(orig) = v.as_str() {
                if let Some((prefix, _)) = k.split_once(':') {
                    if let Some(ch) = prefix.chars().next() {
                        if prefix.len() == 1 && matches!(ch, 'R' | 'W' | 'A') {
                            map.insert(normalize_tracked_acl_key(ch, orig), orig.to_string());
                        }
                    }
                }
            }
        }
        return TrackedDeniesFile {
            schema_version: 1,
            entries: map,
            identities,
        };
    } else if let Some(items) = val.as_array() {
        for item in items {
            if let Some(entry) = item.as_str() {
                if let Some((prefix, orig)) = entry.split_once(':') {
                    if let Some(ch) = prefix.chars().next() {
                        if prefix.len() == 1 && matches!(ch, 'R' | 'W' | 'A') {
                            map.insert(normalize_tracked_acl_key(ch, orig), orig.to_string());
                        }
                    }
                }
            }
        }
        return TrackedDeniesFile {
            schema_version: 1,
            entries: map,
            identities,
        };
    }
    TrackedDeniesFile {
        schema_version: DENIES_SCHEMA_VERSION,
        entries: map,
        identities,
    }
}

/// S3: Returns `true` if a deny ACE must be (re-)applied:
/// - `denies.json` was loaded from an older schema version (`< DENIES_SCHEMA_VERSION`), OR
/// - `key` is not present in `previous`, OR
/// - the live NTFS DACL is missing the required deny ACE (`!live_deny_ace_present`), OR
/// - the file's NTFS identity (`volume_serial:file_index_hi:file_index_lo`) is missing
///   or changed (e.g. after an atomic temp-file rename replacement).
#[cfg_attr(not(windows), allow(dead_code))]
pub fn should_reapply_tracked_deny(
    loaded_schema_version: u64,
    key: &str,
    previous: &BTreeMap<String, String>,
    previous_identities: &BTreeMap<String, String>,
    current_identity: Option<&str>,
    live_deny_ace_present: bool,
) -> bool {
    if loaded_schema_version < DENIES_SCHEMA_VERSION || !previous.contains_key(key) {
        return true;
    }
    if !live_deny_ace_present {
        return true;
    }
    match (previous_identities.get(key), current_identity) {
        (Some(prev_id), Some(cur_id)) => !prev_id.eq_ignore_ascii_case(cur_id),
        _ => true,
    }
}

/// Serializes tracked ACL map (`normalized_key -> original_path`) and file identities
/// with explicit `schema_version`.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn serialize_tracked_denies_file(
    schema_version: u64,
    map: &BTreeMap<String, String>,
    identities: &BTreeMap<String, String>,
) -> String {
    let mut out = format!(r#"{{"schema_version":{schema_version},"entries":{{"#);
    for (idx, (k, v)) in map.iter().enumerate() {
        if idx > 0 {
            out.push(',');
        }
        out.push_str(&json_escape_string(k));
        out.push(':');
        out.push_str(&json_escape_string(v));
    }
    out.push_str(r#"},"identities":{"#);
    for (idx, (k, v)) in identities.iter().enumerate() {
        if idx > 0 {
            out.push(',');
        }
        out.push_str(&json_escape_string(k));
        out.push(':');
        out.push_str(&json_escape_string(v));
    }
    out.push_str("}}");
    out
}

/// Parses tracked ACL entries from `denies.json`, supporting v4/v3/v2 versioned objects,
/// legacy v1 flat objects (`{ "R:c:\\...": "C:\\..." }`), and legacy arrays (`["R:C:\\..."]`).
#[allow(dead_code)]
pub fn parse_tracked_acl_map(raw: &str) -> BTreeMap<String, String> {
    parse_tracked_denies_file(raw).entries
}

/// Serializes tracked ACL map (`normalized_key -> original_path`) to current schema JSON.
#[allow(dead_code)]
pub fn serialize_tracked_acl_map(map: &BTreeMap<String, String>) -> String {
    serialize_tracked_denies_file(DENIES_SCHEMA_VERSION, map, &BTreeMap::new())
}

/// Classifies a `TcpStream::connect_timeout` OS error during `wfp verify`:
/// `WSAEACCES (10013)` indicates active WFP block enforcement (`"blocked"`);
/// timeouts or network-unreachable errors are inconclusive (`"not-run"`).
#[cfg_attr(not(windows), allow(dead_code))]
pub fn classify_wfp_connect_error(raw_os_error: Option<i32>) -> &'static str {
    if raw_os_error == Some(WSAEACCES) {
        "blocked"
    } else {
        "not-run"
    }
}

/// Returns `true` if an environment variable name holds credentials or secrets
/// that must never be forwarded into a sandboxed child process.
pub fn is_sensitive_env_var(key: &str) -> bool {
    let upper = key.to_ascii_uppercase();
    const EXACT_BLOCKED: &[&str] = &[
        "SRT_WIN_SANDBOX_PASSWORD",
        "ANTHROPIC_API_KEY",
        "ANTHROPIC_AUTH_TOKEN",
        "CLAUDE_CODE_OAUTH_TOKEN",
        "CLAUDE_API_KEY",
        "OPENAI_API_KEY",
        "GEMINI_API_KEY",
        "GOOGLE_API_KEY",
        "AWS_ACCESS_KEY_ID",
        "AWS_SECRET_ACCESS_KEY",
        "AWS_SESSION_TOKEN",
        "GITHUB_TOKEN",
        "GH_TOKEN",
        "NPM_TOKEN",
        "AZURE_CLIENT_SECRET",
        "GCP_SERVICE_ACCOUNT_KEY",
    ];
    if EXACT_BLOCKED.contains(&upper.as_str()) {
        return true;
    }
    upper.ends_with("_API_KEY")
        || upper.ends_with("_SECRET_KEY")
        || upper.ends_with("_ACCESS_KEY")
        || upper.ends_with("_SECRET")
        || upper.ends_with("_PASSWORD")
        || upper.ends_with("_TOKEN")
        || upper.ends_with("_PRIVATE_KEY")
}

/// Safe CA trust-bundle and proxy variables that may be forwarded from the parent
/// environment into the sandboxed child process.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn is_safe_ca_or_proxy_env_var(key: &str) -> bool {
    const CA_AND_PROXY_ALLOWLIST: &[&str] = &[
        "NODE_EXTRA_CA_CERTS",
        "SSL_CERT_FILE",
        "CURL_CA_BUNDLE",
        "REQUESTS_CA_BUNDLE",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "NO_PROXY",
    ];
    let upper = key.to_ascii_uppercase();
    CA_AND_PROXY_ALLOWLIST.contains(&upper.as_str())
}

/// Filters environment variables to a minimal safe allowlist when `CreateEnvironmentBlock`
/// is unavailable, ensuring host secrets and inaccessible host user `TEMP`/`TMP`
/// paths are never inherited by sandboxed processes.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn filter_safe_fallback_env(vars: Vec<(String, String)>) -> Vec<(String, String)> {
    const SAFE_ALLOWLIST: &[&str] = &[
        "SYSTEMROOT",
        "WINDIR",
        "COMSPEC",
        "PATHEXT",
        "PATH",
        "OS",
        "PROCESSOR_ARCHITECTURE",
        "NUMBER_OF_PROCESSORS",
        "SYSTEMDRIVE",
        "PROGRAMFILES",
        "PROGRAMFILES(X86)",
        "COMMONPROGRAMFILES",
        "PROGRAMDATA",
        "NODE_EXTRA_CA_CERTS",
        "SSL_CERT_FILE",
        "CURL_CA_BUNDLE",
        "REQUESTS_CA_BUNDLE",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "NO_PROXY",
    ];
    vars.into_iter()
        .filter(|(k, _)| {
            let upper = k.to_ascii_uppercase();
            SAFE_ALLOWLIST.contains(&upper.as_str()) && !is_sensitive_env_var(k)
        })
        .collect()
}

pub fn validate_acl_holder_options(
    opts: &AclHolderOptions,
    current_sid: Option<&str>,
) -> Result<(), BackendError> {
    if opts.holder_pid == 0 {
        return Err(BackendError::validation(
            "--holder-pid must be a positive process ID",
        ));
    }
    ensure_not_current_user_sid(&opts.sandbox_user_sid, current_sid)
}

pub fn compute_wfp_filter_count(
    state: &str,
    has_proxy_range: bool,
    allow_loopback: bool,
) -> u32 {
    match state {
        "installed" => {
            let mut count = 2u32;
            if has_proxy_range {
                count += 2;
            }
            if allow_loopback {
                count += 2;
            }
            count
        }
        "degraded" => 1,
        _ => 0,
    }
}

#[cfg_attr(windows, allow(dead_code))]
pub fn derive_distinct_sandbox_sid(real_user_sid: &str) -> String {
    if let Some((prefix, rid_str)) = real_user_sid.rsplit_once('-') {
        if prefix.starts_with("S-1-5-21-") {
            let rid = rid_str.parse::<u32>().unwrap_or(1001);
            let sb_rid = if rid == 2002 { 2003 } else { 2002 };
            return format!("{prefix}-{sb_rid}");
        }
    }
    "S-1-5-21-3623811015-3361044348-30300820-2002".to_string()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AclHeldEntry {
    pub sid_lower: String,
    pub kind: String,
    pub path_key: String,
    pub original_path: String,
    pub holders: BTreeSet<u32>,
    pub created_placeholder: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AclHoldersTable {
    pub entries: BTreeMap<String, AclHeldEntry>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RevokedGrantStep {
    pub original_path: String,
    pub read_still_held: bool,
    pub write_still_held: bool,
    pub was_write_grant: bool,
}

impl RevokedGrantStep {
    pub fn to_outcome(&self) -> AclPathOutcome {
        let any_held = self.read_still_held || self.write_still_held;
        AclPathOutcome {
            path: self.original_path.clone(),
            status: if any_held {
                "stillHeld".to_string()
            } else {
                "revoked".to_string()
            },
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RestoredStampStep {
    pub original_path: String,
    pub deny_read_still_held: bool,
    pub deny_write_still_held: bool,
    pub created_placeholder: bool,
}

impl RestoredStampStep {
    pub fn to_outcome(&self) -> AclPathOutcome {
        let any_held = self.deny_read_still_held || self.deny_write_still_held;
        AclPathOutcome {
            path: self.original_path.clone(),
            status: if any_held {
                "stillHeld".to_string()
            } else {
                "revoked".to_string()
            },
        }
    }
}

impl AclHoldersTable {
    fn composite_key(sid_lower: &str, kind: &str, path_key: &str) -> String {
        format!("{sid_lower}|{kind}|{path_key}")
    }

    pub fn record_entry(
        &mut self,
        sid: &str,
        holder_pid: u32,
        kind: &str,
        path_key: &str,
        original_path: &str,
        created_placeholder: bool,
    ) {
        let sid_lower = sid.to_ascii_lowercase();
        let key = Self::composite_key(&sid_lower, kind, path_key);
        let entry = self.entries.entry(key).or_insert_with(|| AclHeldEntry {
            sid_lower,
            kind: kind.to_string(),
            path_key: path_key.to_string(),
            original_path: original_path.to_string(),
            holders: BTreeSet::new(),
            created_placeholder,
        });
        if created_placeholder {
            entry.created_placeholder = true;
        }
        entry.holders.insert(holder_pid);
    }

    pub fn revoke_grants(&mut self, sid: &str, holder_pid: u32) -> Vec<RevokedGrantStep> {
        let sid_lower = sid.to_ascii_lowercase();
        let mut affected: BTreeMap<String, (String, bool)> = BTreeMap::new();

        let keys: Vec<String> = self.entries.keys().cloned().collect();
        for key in keys {
            let mut drop_entry = false;
            if let Some(entry) = self.entries.get_mut(&key) {
                if entry.sid_lower == sid_lower
                    && (entry.kind == "GR" || entry.kind == "GW")
                    && entry.holders.remove(&holder_pid)
                {
                    let was_write = entry.kind == "GW";
                    let rec = affected
                        .entry(entry.path_key.clone())
                        .or_insert_with(|| (entry.original_path.clone(), false));
                    if was_write {
                        rec.1 = true;
                    }
                    if entry.holders.is_empty() {
                        drop_entry = true;
                    }
                }
            }
            if drop_entry {
                self.entries.remove(&key);
            }
        }

        let mut steps = Vec::with_capacity(affected.len());
        for (path_key, (original_path, was_write_grant)) in affected {
            let gr_key = Self::composite_key(&sid_lower, "GR", &path_key);
            let gw_key = Self::composite_key(&sid_lower, "GW", &path_key);
            let read_still_held = self
                .entries
                .get(&gr_key)
                .is_some_and(|e| !e.holders.is_empty());
            let write_still_held = self
                .entries
                .get(&gw_key)
                .is_some_and(|e| !e.holders.is_empty());
            steps.push(RevokedGrantStep {
                original_path,
                read_still_held,
                write_still_held,
                was_write_grant,
            });
        }
        steps
    }

    pub fn restore_stamps(&mut self, sid: &str, holder_pid: u32) -> Vec<RestoredStampStep> {
        let sid_lower = sid.to_ascii_lowercase();
        let mut affected: BTreeMap<String, (String, bool)> = BTreeMap::new();

        let keys: Vec<String> = self.entries.keys().cloned().collect();
        for key in keys {
            let mut drop_entry = false;
            if let Some(entry) = self.entries.get_mut(&key) {
                if entry.sid_lower == sid_lower
                    && (entry.kind == "DR" || entry.kind == "DW")
                    && entry.holders.remove(&holder_pid)
                {
                    let created_ph = entry.created_placeholder;
                    let rec = affected
                        .entry(entry.path_key.clone())
                        .or_insert_with(|| (entry.original_path.clone(), false));
                    if created_ph {
                        rec.1 = true;
                    }
                    if entry.holders.is_empty() {
                        drop_entry = true;
                    }
                }
            }
            if drop_entry {
                self.entries.remove(&key);
            }
        }

        let mut steps = Vec::with_capacity(affected.len());
        for (path_key, (original_path, created_placeholder)) in affected {
            let dr_key = Self::composite_key(&sid_lower, "DR", &path_key);
            let dw_key = Self::composite_key(&sid_lower, "DW", &path_key);
            let deny_read_still_held = self
                .entries
                .get(&dr_key)
                .is_some_and(|e| !e.holders.is_empty());
            let deny_write_still_held = self
                .entries
                .get(&dw_key)
                .is_some_and(|e| !e.holders.is_empty());
            steps.push(RestoredStampStep {
                original_path,
                deny_read_still_held,
                deny_write_still_held,
                created_placeholder,
            });
        }
        steps
    }

    pub fn to_json(&self) -> String {
        let mut out = String::from("{\"entries\":[");
        for (i, entry) in self.entries.values().enumerate() {
            if i > 0 {
                out.push(',');
            }
            let holders_str = entry
                .holders
                .iter()
                .map(u32::to_string)
                .collect::<Vec<_>>()
                .join(",");
            out.push_str(&format!(
                "{{\"sid\":{},\"kind\":{},\"pathKey\":{},\"originalPath\":{},\"holders\":[{}],\"placeholder\":{}}}",
                json_escape_string(&entry.sid_lower),
                json_escape_string(&entry.kind),
                json_escape_string(&entry.path_key),
                json_escape_string(&entry.original_path),
                holders_str,
                entry.created_placeholder,
            ));
        }
        out.push_str("]}");
        out
    }

    pub fn from_json(raw: &str) -> Self {
        let Ok(val) = parse_json(raw) else {
            return Self::default();
        };
        let Some(arr) = val
            .as_object()
            .and_then(|o| o.get("entries"))
            .and_then(JsonValue::as_array)
        else {
            return Self::default();
        };
        let mut table = Self::default();
        for item in arr {
            let Some(obj) = item.as_object() else {
                continue;
            };
            let Some(sid_lower) = obj.get("sid").and_then(JsonValue::as_str) else {
                continue;
            };
            let Some(kind) = obj.get("kind").and_then(JsonValue::as_str) else {
                continue;
            };
            let Some(path_key) = obj.get("pathKey").and_then(JsonValue::as_str) else {
                continue;
            };
            let Some(original_path) = obj.get("originalPath").and_then(JsonValue::as_str) else {
                continue;
            };
            let Some(holders_arr) = obj.get("holders").and_then(JsonValue::as_array) else {
                continue;
            };
            let mut holders = BTreeSet::new();
            for h in holders_arr {
                if let Some(pid_u64) = h.as_u64() {
                    if let Ok(pid) = u32::try_from(pid_u64) {
                        if pid > 0 {
                            holders.insert(pid);
                        }
                    }
                }
            }
            if holders.is_empty() {
                continue;
            }
            let created_placeholder = obj
                .get("placeholder")
                .and_then(JsonValue::as_bool)
                .unwrap_or(false);
            let key = Self::composite_key(sid_lower, kind, path_key);
            table.entries.insert(
                key,
                AclHeldEntry {
                    sid_lower: sid_lower.to_string(),
                    kind: kind.to_string(),
                    path_key: path_key.to_string(),
                    original_path: original_path.to_string(),
                    holders,
                    created_placeholder,
                },
            );
        }
        table
    }
}
