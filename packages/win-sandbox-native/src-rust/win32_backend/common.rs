use crate::protocol::{json_escape_string, parse_json, DeniesRequest};
use crate::security::{
    build_windows_command_line, reject_batch_script_program, sanitize_path, validate_guid,
    validate_probe_target, validate_proxy_port, validate_proxy_port_range, validate_proxy_url,
    validate_sandbox_username, validate_windows_sid, DEFAULT_PROXY_PORT_END,
    DEFAULT_PROXY_PORT_START, DEFAULT_SANDBOX_USERNAME, DEFAULT_WFP_SUBLAYER_GUID,
    EXIT_RUNTIME_ERROR, EXIT_UAC_CANCELLED, EXIT_VALIDATION, EXIT_WFP_ERROR,
};
use std::collections::BTreeMap;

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
}

#[derive(Debug, Clone, Default)]
pub struct StatusOptions {
    pub sublayer_guid: Option<String>,
}

#[derive(Debug, Clone)]
pub struct InstallOptions {
    pub sandbox_user: String,
    pub real_user_sid: Option<String>,
    pub sublayer_guid: String,
    pub proxy_port_range: [u16; 2],
    pub allow_loopback: bool,
    pub uac_child: bool,
}

impl Default for InstallOptions {
    fn default() -> Self {
        Self {
            sandbox_user: DEFAULT_SANDBOX_USERNAME.to_string(),
            real_user_sid: None,
            sublayer_guid: DEFAULT_WFP_SUBLAYER_GUID.to_string(),
            proxy_port_range: [DEFAULT_PROXY_PORT_START, DEFAULT_PROXY_PORT_END],
            allow_loopback: true,
            uac_child: false,
        }
    }
}

#[derive(Debug, Clone)]
pub struct UninstallOptions {
    pub sandbox_user: String,
    pub sublayer_guid: String,
    pub uac_child: bool,
}

impl Default for UninstallOptions {
    fn default() -> Self {
        Self {
            sandbox_user: DEFAULT_SANDBOX_USERNAME.to_string(),
            sublayer_guid: DEFAULT_WFP_SUBLAYER_GUID.to_string(),
            uac_child: false,
        }
    }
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

/// Builds `icacls.exe` arguments to harden the `ProgramData\sandbox-runtime` state
/// directory so only `SYSTEM`, `Administrators`, and the validated real user SID
/// have access (removing inherited `Users` write access).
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
            args.push(format!("*{sid}:(OI)(CI)F"));
        }
    }
    args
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
