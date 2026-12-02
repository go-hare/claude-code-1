use super::common::*;
use crate::protocol::{
    json_escape_string, json_opt_string, json_string_array, parse_json, AclGrantRequest,
    AclPathOutcome, AclStampRequest, DeniesRequest, DeniesResponse, JsonValue, MxcProbeResponse,
    MxcProbes, MxcUiCapabilities, ProfileForgetResponse, StatusResponse, UserStatus, WfpStatus,
    WfpVerifyResponse,
};
use crate::security::{
    build_windows_command_line, canonicalize_path_best_effort, parse_and_fingerprint_x509_cert,
    reject_batch_script_program, reject_symlinks_and_reparse_points, sanitize_path, validate_guid,
    validate_proxy_port, validate_proxy_url, MAX_X509_CERT_BYTES,
};
use std::collections::{BTreeMap, BTreeSet};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Instant;

const TEST_DEFAULT_REAL_USER_SID: &str = "S-1-5-21-3623811015-3361044348-30300820-1001";

#[derive(Debug, Clone)]
struct TestPersistedState {
    provisioned: bool,
    cred_present: bool,
    real_user_sid: Option<String>,
    sandbox_user: Option<String>,
    sandbox_user_sid: Option<String>,
    seclogon_state: String,
    ca_cert_thumb: Option<String>,
    ca_cert_pem: Option<String>,
    wfp_state: String,
    allow_loopback: bool,
    no_net: bool,
    sublayer_guid: Option<String>,
    proxy_port_range: Option<[u16; 2]>,
    profile_read_granted: bool,
    deny_read: BTreeSet<String>,
    deny_write: BTreeSet<String>,
    allow_write: BTreeSet<String>,
    deny_identities: BTreeMap<String, String>,
}

impl Default for TestPersistedState {
    fn default() -> Self {
        Self {
            provisioned: false,
            cred_present: false,
            real_user_sid: None,
            sandbox_user: None,
            sandbox_user_sid: None,
            seclogon_state: "unknown".to_string(),
            ca_cert_thumb: None,
            ca_cert_pem: None,
            wfp_state: "absent".to_string(),
            allow_loopback: false,
            no_net: false,
            sublayer_guid: None,
            proxy_port_range: None,
            profile_read_granted: false,
            deny_read: BTreeSet::new(),
            deny_write: BTreeSet::new(),
            allow_write: BTreeSet::new(),
            deny_identities: BTreeMap::new(),
        }
    }
}

impl TestPersistedState {
    fn effective_sandbox_sid(&self) -> Option<String> {
        if !self.provisioned {
            return None;
        }
        self.sandbox_user_sid.clone().or_else(|| {
            Some(derive_distinct_sandbox_sid(
                self.real_user_sid
                    .as_deref()
                    .unwrap_or(TEST_DEFAULT_REAL_USER_SID),
            ))
        })
    }

    fn to_status(&self) -> StatusResponse {
        let sb_sid = self.effective_sandbox_sid();
        let filters = compute_wfp_filter_count(
            &self.wfp_state,
            self.proxy_port_range.is_some(),
            self.allow_loopback,
        );
        let hint = if self.wfp_state == "cannot-read" {
            Some("Run from an elevated prompt to enumerate BFE filters.".to_string())
        } else {
            None
        };
        let wfp_user_sid = if self.wfp_state == "installed" {
            sb_sid.clone()
        } else {
            None
        };
        StatusResponse {
            user: UserStatus {
                provisioned: self.provisioned,
                cred_present: self.cred_present,
                real_user_sid: self.real_user_sid.clone(),
                sandbox_user: self.sandbox_user.clone(),
                sandbox_user_sid: sb_sid,
                seclogon_state: self.seclogon_state.clone(),
                ca_cert_thumb: self.ca_cert_thumb.clone(),
                ca_cert_pem: self.ca_cert_pem.clone(),
            },
            wfp: WfpStatus {
                state: self.wfp_state.clone(),
                allow_loopback: self.allow_loopback,
                sublayer_guid: self.sublayer_guid.clone(),
                proxy_port_range: self.proxy_port_range,
                filters,
                user_sid: wfp_user_sid,
                hint,
            },
        }
    }

    fn to_json(&self) -> String {
        let port_range = match self.proxy_port_range {
            Some([s, e]) => format!("[{s},{e}]"),
            None => "null".to_string(),
        };
        let dr: Vec<String> = self.deny_read.iter().cloned().collect();
        let dw: Vec<String> = self.deny_write.iter().cloned().collect();
        let aw: Vec<String> = self.allow_write.iter().cloned().collect();
        let mut ids_json = String::from("{");
        for (idx, (k, v)) in self.deny_identities.iter().enumerate() {
            if idx > 0 {
                ids_json.push(',');
            }
            ids_json.push_str(&json_escape_string(k));
            ids_json.push(':');
            ids_json.push_str(&json_escape_string(v));
        }
        ids_json.push('}');
        format!(
            "{{\"provisioned\":{},\"credPresent\":{},\"realUserSid\":{},\"sandboxUser\":{},\"sandboxUserSid\":{},\"seclogonState\":{},\"caCertThumb\":{},\"caCertPem\":{},\"wfpState\":{},\"allowLoopback\":{},\"noNet\":{},\"sublayerGuid\":{},\"proxyPortRange\":{},\"profileReadGranted\":{},\"denyRead\":{},\"denyWrite\":{},\"allowWrite\":{},\"denyIdentities\":{}}}",
            self.provisioned,
            self.cred_present,
            json_opt_string(&self.real_user_sid),
            json_opt_string(&self.sandbox_user),
            json_opt_string(&self.sandbox_user_sid),
            json_escape_string(&self.seclogon_state),
            json_opt_string(&self.ca_cert_thumb),
            json_opt_string(&self.ca_cert_pem),
            json_escape_string(&self.wfp_state),
            self.allow_loopback,
            self.no_net,
            json_opt_string(&self.sublayer_guid),
            port_range,
            self.profile_read_granted,
            json_string_array(&dr),
            json_string_array(&dw),
            json_string_array(&aw),
            ids_json,
        )
    }

    fn from_json(raw: &str) -> Result<Self, String> {
        let val = parse_json(raw)?;
        let map = val
            .as_object()
            .ok_or_else(|| "State JSON must be an object".to_string())?;
        let get_bool = |k: &str| map.get(k).and_then(JsonValue::as_bool).unwrap_or(false);
        let get_opt_str = |k: &str| {
            map.get(k)
                .and_then(JsonValue::as_str)
                .map(ToString::to_string)
        };
        let get_set = |k: &str| -> BTreeSet<String> {
            map.get(k)
                .and_then(JsonValue::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|v| v.as_str().map(ToString::to_string))
                        .collect()
                })
                .unwrap_or_default()
        };
        let deny_identities = map
            .get("denyIdentities")
            .and_then(JsonValue::as_object)
            .map(|obj| {
                obj.iter()
                    .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_string())))
                    .collect()
            })
            .unwrap_or_default();
        let proxy_port_range = map
            .get("proxyPortRange")
            .and_then(JsonValue::as_array)
            .and_then(|arr| {
                if arr.len() == 2 {
                    Some([arr[0].as_u16()?, arr[1].as_u16()?])
                } else {
                    None
                }
            });

        Ok(Self {
            provisioned: get_bool("provisioned"),
            cred_present: get_bool("credPresent"),
            real_user_sid: get_opt_str("realUserSid"),
            sandbox_user: get_opt_str("sandboxUser"),
            sandbox_user_sid: get_opt_str("sandboxUserSid"),
            seclogon_state: get_opt_str("seclogonState").unwrap_or_else(|| "unknown".into()),
            ca_cert_thumb: get_opt_str("caCertThumb"),
            ca_cert_pem: get_opt_str("caCertPem"),
            wfp_state: get_opt_str("wfpState").unwrap_or_else(|| "absent".into()),
            allow_loopback: get_bool("allowLoopback"),
            no_net: get_bool("noNet"),
            sublayer_guid: get_opt_str("sublayerGuid"),
            proxy_port_range,
            profile_read_granted: get_bool("profileReadGranted"),
            deny_read: get_set("denyRead"),
            deny_write: get_set("denyWrite"),
            allow_write: get_set("allowWrite"),
            deny_identities,
        })
    }
}

fn test_state_dir() -> Option<PathBuf> {
    #[cfg(any(test, debug_assertions, feature = "test-harness"))]
    {
        std::env::var("SRT_WIN_TEST_STATE_DIR")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .map(PathBuf::from)
    }
    #[cfg(not(any(test, debug_assertions, feature = "test-harness")))]
    {
        None
    }
}

fn state_file_path(dir: &PathBuf) -> PathBuf {
    dir.join("state.json")
}

fn load_state(dir: &PathBuf) -> Result<TestPersistedState, BackendError> {
    let path = state_file_path(dir);
    if !path.exists() {
        return Ok(TestPersistedState::default());
    }
    let raw = std::fs::read_to_string(&path)
        .map_err(|e| BackendError::runtime(format!("Failed to read test state: {e}")))?;
    TestPersistedState::from_json(&raw)
        .map_err(|e| BackendError::runtime(format!("Corrupt test state JSON: {e}")))
}

fn save_state(dir: &PathBuf, state: &TestPersistedState) -> Result<(), BackendError> {
    std::fs::create_dir_all(dir)
        .map_err(|e| BackendError::runtime(format!("Failed to create test state dir: {e}")))?;
    std::fs::write(state_file_path(dir), state.to_json())
        .map_err(|e| BackendError::runtime(format!("Failed to write test state: {e}")))
}

fn check_test_fault_injection() -> Result<(), BackendError> {
    #[cfg(any(test, debug_assertions, feature = "test-harness"))]
    {
        if std::env::var("SRT_WIN_TEST_SIMULATE_UAC_CANCEL").as_deref() == Ok("1") {
            return Err(BackendError::uac_cancelled(
                "Simulated UAC elevation cancellation",
            ));
        }
        if std::env::var("SRT_WIN_TEST_SIMULATE_WFP_ERROR").as_deref() == Ok("1") {
            return Err(BackendError::wfp("Simulated WFP subsystem failure"));
        }
    }
    Ok(())
}

fn should_defer_profile_forget_in_test() -> bool {
    #[cfg(any(test, debug_assertions, feature = "test-harness"))]
    {
        std::env::var("SRT_WIN_TEST_DEFER_PROFILE_FORGET").as_deref() == Ok("1")
    }
    #[cfg(not(any(test, debug_assertions, feature = "test-harness")))]
    {
        false
    }
}

#[cfg(unix)]
fn unix_file_identity(path: &std::path::Path) -> Option<String> {
    use std::os::unix::fs::MetadataExt;
    let meta = std::fs::symlink_metadata(path).ok()?;
    Some(format!("{:016x}:{:016x}", meta.dev(), meta.ino()))
}

#[cfg(not(unix))]
fn unix_file_identity(_path: &std::path::Path) -> Option<String> {
    None
}

pub fn cmd_status(opts: &StatusOptions) -> Result<StatusResponse, BackendError> {
    validate_status_options(opts)?;
    let Some(dir) = test_state_dir() else {
        return Ok(StatusResponse::absent());
    };
    let mut status = load_state(&dir)?.to_status();
    if let Some(ref requested_guid) = opts.sublayer_guid {
        let matches = status
            .wfp
            .sublayer_guid
            .as_deref()
            .is_some_and(|g| g.eq_ignore_ascii_case(requested_guid));
        if !matches {
            status.wfp.state = "absent".to_string();
            status.wfp.allow_loopback = false;
            status.wfp.sublayer_guid = None;
            status.wfp.proxy_port_range = None;
            status.wfp.filters = 0;
            status.wfp.user_sid = None;
            status.wfp.hint = None;
        }
    }
    Ok(status)
}

pub fn cmd_user_status() -> Result<UserStatus, BackendError> {
    cmd_status(&StatusOptions::default()).map(|s| s.user)
}

pub fn cmd_wfp_status(opts: &StatusOptions) -> Result<WfpStatus, BackendError> {
    cmd_status(opts).map(|s| s.wfp)
}

pub fn cmd_install(opts: &InstallOptions) -> Result<StatusResponse, BackendError> {
    validate_install_options(opts)?;
    let Some(dir) = test_state_dir() else {
        return Err(BackendError::runtime(
            "Windows native sandbox install requires native Windows",
        ));
    };
    check_test_fault_injection()?;
    let prev = load_state(&dir)?;
    if !opts.force
        && prev.wfp_state == "installed"
        && prev
            .sublayer_guid
            .as_deref()
            .is_some_and(|g| g.eq_ignore_ascii_case(&opts.sublayer_guid))
    {
        let port_conflict =
            opts.proxy_port_range_explicit && prev.proxy_port_range != Some(opts.proxy_port_range);
        let user_conflict = opts.sandbox_user_explicit
            && prev
                .sandbox_user
                .as_deref()
                .is_some_and(|u| !u.eq_ignore_ascii_case(&opts.sandbox_user));
        if port_conflict || user_conflict {
            return Err(BackendError::install_conflict(
                "WFP filters already exist under this sublayer with a different port range or sandbox user; pass --force to replace",
            ));
        }
    }
    let real_sid = opts
        .real_user_sid
        .clone()
        .unwrap_or_else(|| TEST_DEFAULT_REAL_USER_SID.to_string());
    let sb_sid = derive_distinct_sandbox_sid(&real_sid);
    let preserve_ca = prev
        .sandbox_user
        .as_deref()
        .is_some_and(|u| u.eq_ignore_ascii_case(&opts.sandbox_user));
    let effective_allow_loopback = opts.allow_loopback && !opts.no_net;
    let state = TestPersistedState {
        provisioned: true,
        cred_present: true,
        real_user_sid: Some(real_sid),
        sandbox_user: Some(opts.sandbox_user.clone()),
        sandbox_user_sid: Some(sb_sid),
        seclogon_state: "running".to_string(),
        ca_cert_thumb: if preserve_ca { prev.ca_cert_thumb } else { None },
        ca_cert_pem: if preserve_ca { prev.ca_cert_pem } else { None },
        wfp_state: "installed".to_string(),
        allow_loopback: effective_allow_loopback,
        no_net: opts.no_net,
        sublayer_guid: Some(opts.sublayer_guid.clone()),
        proxy_port_range: if should_install_proxy_loopback_filters(
            effective_allow_loopback,
            opts.no_net,
            opts.proxy_port_range_explicit,
        ) {
            Some(opts.proxy_port_range)
        } else {
            None
        },
        profile_read_granted: true,
        deny_read: BTreeSet::new(),
        deny_write: BTreeSet::new(),
        allow_write: BTreeSet::new(),
        deny_identities: BTreeMap::new(),
    };
    save_state(&dir, &state)?;
    Ok(state.to_status())
}

pub fn cmd_uninstall(opts: &UninstallOptions) -> Result<StatusResponse, BackendError> {
    validate_uninstall_options(opts)?;
    let Some(dir) = test_state_dir() else {
        return Err(BackendError::runtime(
            "Windows native sandbox uninstall requires native Windows",
        ));
    };
    check_test_fault_injection()?;
    if opts.keep_user {
        let mut state = load_state(&dir)?;
        state.wfp_state = "absent".to_string();
        state.allow_loopback = false;
        state.no_net = false;
        state.sublayer_guid = None;
        state.proxy_port_range = None;
        save_state(&dir, &state)?;
        return Ok(state.to_status());
    }
    let path = state_file_path(&dir);
    if path.exists() {
        std::fs::remove_file(&path)
            .map_err(|e| BackendError::runtime(format!("Failed to remove test state: {e}")))?;
    }
    let holders_path = acl_holders_file_path(&dir);
    if holders_path.exists() {
        let _ = std::fs::remove_file(&holders_path);
    }
    Ok(StatusResponse::absent())
}

pub fn cmd_wfp_verify(opts: &WfpVerifyOptions) -> Result<WfpVerifyResponse, BackendError> {
    validate_wfp_verify_options(opts)?;
    let Some(dir) = test_state_dir() else {
        return Ok(WfpVerifyResponse {
            egress_probe: "not-run".to_string(),
            target: opts.target.clone(),
            write_restricted_token: false,
        });
    };
    check_test_fault_injection()?;
    let state = load_state(&dir)?;
    let installed = state.provisioned && state.wfp_state == "installed";
    Ok(WfpVerifyResponse {
        egress_probe: if installed {
            "blocked".to_string()
        } else {
            "allowed".to_string()
        },
        target: opts.target.clone(),
        write_restricted_token: installed,
    })
}

pub fn cmd_profile_forget(
    opts: &ProfileForgetOptions,
) -> Result<ProfileForgetResponse, BackendError> {
    validate_profile_forget_options(opts)?;
    let Some(dir) = test_state_dir() else {
        return Ok(ProfileForgetResponse {
            cleared: false,
            deferred: false,
        });
    };
    let mut state = load_state(&dir)?;
    if let Some(ref sid) = opts.sid {
        ensure_not_current_user_sid(sid, state.real_user_sid.as_deref())?;
    }
    if should_defer_profile_forget_in_test() {
        return Ok(ProfileForgetResponse {
            cleared: false,
            deferred: true,
        });
    }
    let was_granted = state.profile_read_granted;
    state.profile_read_granted = false;
    save_state(&dir, &state)?;
    Ok(ProfileForgetResponse {
        cleared: was_granted,
        deferred: false,
    })
}

pub fn cmd_denies(req: &DeniesRequest) -> Result<DeniesResponse, BackendError> {
    validate_denies_request(req)?;
    let Some(dir) = test_state_dir() else {
        return Err(BackendError::runtime(
            "Windows native sandbox denies require native Windows",
        ));
    };
    let started = Instant::now();
    let deadline = req.deadline_ms.map(std::time::Duration::from_millis);
    let mut state = load_state(&dir)?;
    if !state.provisioned {
        return Err(BackendError::runtime(
            "Sandbox user is not provisioned; run 'install' first",
        ));
    }
    if let Some(ref sid) = req.sid {
        ensure_not_current_user_sid(sid, state.real_user_sid.as_deref())?;
    }

    let prev_deny_read: BTreeSet<String> = state
        .deny_read
        .iter()
        .map(|p| normalize_windows_path_key(p))
        .collect();
    let prev_deny_write: BTreeSet<String> = state
        .deny_write
        .iter()
        .map(|p| normalize_windows_path_key(p))
        .collect();
    let prev_identities = state.deny_identities.clone();

    let mut new_deny_read = BTreeSet::new();
    let mut new_deny_write = BTreeSet::new();
    let mut new_allow_write = BTreeSet::new();
    let mut new_identities = BTreeMap::new();

    let mut canon_allow_writes: Vec<String> = Vec::with_capacity(req.allow_write.len());
    for raw_allow in &req.allow_write {
        let sanitized = sanitize_path(raw_allow).map_err(BackendError::validation)?;
        reject_symlinks_and_reparse_points(std::path::Path::new(&sanitized))
            .map_err(BackendError::validation)?;
        let canon = canonicalize_path_best_effort(&sanitized).map_err(BackendError::validation)?;
        reject_symlinks_and_reparse_points(&canon).map_err(BackendError::validation)?;
        canon_allow_writes.push(canon.to_string_lossy().into_owned());
    }

    let mut in_place = 0u64;
    let mut planted = 0u64;
    let mut laid = 0u64;
    let mut pushed_down = 0u64;
    let mut guarded = 0u64;
    let mut extras_skipped = 0u64;
    let mut stands = 0u64;
    let mut handed_back = 0u64;
    let mut deadline_expired = false;
    let mut unguarded_errors: Vec<String> = Vec::new();

    for raw in &req.deny_read {
        let sanitized = sanitize_path(raw).map_err(BackendError::validation)?;
        reject_symlinks_and_reparse_points(std::path::Path::new(&sanitized))
            .map_err(BackendError::validation)?;
        let canon = canonicalize_path_best_effort(&sanitized).map_err(BackendError::validation)?;
        reject_symlinks_and_reparse_points(&canon).map_err(BackendError::validation)?;
        let canon_str = canon.to_string_lossy().into_owned();
        let norm = normalize_windows_path_key(&canon_str);
        let id_key = format!("R:{norm}");
        let cur_id = unix_file_identity(&canon);
        let identity_changed = match (&cur_id, prev_identities.get(&id_key)) {
            (Some(now), Some(prev)) => now != prev,
            (Some(_), None) => true,
            _ => false,
        };
        if deadline.is_some_and(|d| started.elapsed() >= d) {
            deadline_expired = true;
            extras_skipped += 1;
            if canon.exists() && (!prev_deny_read.contains(&norm) || identity_changed) {
                unguarded_errors.push(format!(
                    "Deadline expired before guarding existing denyRead target '{canon_str}'"
                ));
            } else if let Some(root) =
                find_matching_allow_write_root(&canon_str, &canon_allow_writes)
            {
                unguarded_errors.push(format!(
                    "Deadline expired before guarding denyRead target '{canon_str}' inside allowWrite root '{root}'"
                ));
            }
            continue;
        }
        if new_deny_read.insert(norm.clone()) {
            if let Some(id) = cur_id {
                new_identities.insert(id_key, id);
            }
            if prev_deny_read.contains(&norm) && !identity_changed {
                in_place += 1;
                stands += 1;
            } else {
                planted += 1;
                guarded += 1;
            }
        }
    }
    for raw in &req.deny_write {
        let sanitized = sanitize_path(raw).map_err(BackendError::validation)?;
        reject_symlinks_and_reparse_points(std::path::Path::new(&sanitized))
            .map_err(BackendError::validation)?;
        let canon = canonicalize_path_best_effort(&sanitized).map_err(BackendError::validation)?;
        reject_symlinks_and_reparse_points(&canon).map_err(BackendError::validation)?;
        let canon_str = canon.to_string_lossy().into_owned();
        let norm = normalize_windows_path_key(&canon_str);
        let id_key = format!("W:{norm}");
        let cur_id = unix_file_identity(&canon);
        let identity_changed = match (&cur_id, prev_identities.get(&id_key)) {
            (Some(now), Some(prev)) => now != prev,
            (Some(_), None) => true,
            _ => false,
        };
        if deadline.is_some_and(|d| started.elapsed() >= d) {
            deadline_expired = true;
            extras_skipped += 1;
            if canon.exists() && (!prev_deny_write.contains(&norm) || identity_changed) {
                unguarded_errors.push(format!(
                    "Deadline expired before guarding existing denyWrite target '{canon_str}'"
                ));
            } else if let Some(root) =
                find_matching_allow_write_root(&canon_str, &canon_allow_writes)
            {
                unguarded_errors.push(format!(
                    "Deadline expired before guarding denyWrite target '{canon_str}' inside allowWrite root '{root}'"
                ));
            }
            continue;
        }
        if new_deny_write.insert(norm.clone()) {
            if let Some(id) = cur_id {
                new_identities.insert(id_key, id);
            }
            if prev_deny_write.contains(&norm) && !identity_changed {
                in_place += 1;
                stands += 1;
            } else {
                planted += 1;
                guarded += 1;
            }
        }
    }
    if !unguarded_errors.is_empty() {
        return Err(BackendError::runtime(format!(
            "Unguarded deny target(s) before allowWrite grant: {}",
            unguarded_errors.join("; ")
        )));
    }
    for canon_str in &canon_allow_writes {
        if deadline.is_some_and(|d| started.elapsed() >= d) {
            deadline_expired = true;
            extras_skipped += 1;
            continue;
        }
        let norm = normalize_windows_path_key(canon_str);
        if new_allow_write.insert(norm.clone()) {
            laid += 1;
            if new_deny_write
                .iter()
                .any(|dw| norm.starts_with(dw.as_str()) && norm.len() > dw.len())
            {
                pushed_down += 1;
            }
        }
    }

    // R3-P0-3: On deadline expiry, preserve ALL previous tracked denies and skip stale removal.
    if deadline_expired {
        for old in &prev_deny_read {
            new_deny_read.insert(old.clone());
        }
        for old in &prev_deny_write {
            new_deny_write.insert(old.clone());
        }
        for old in &state.allow_write {
            new_allow_write.insert(normalize_windows_path_key(old));
        }
        for (k, v) in &prev_identities {
            new_identities.entry(k.clone()).or_insert_with(|| v.clone());
        }
    } else {
        for old in &prev_deny_read {
            if !new_deny_read.contains(old) {
                handed_back += 1;
            }
        }
        for old in &prev_deny_write {
            if !new_deny_write.contains(old) {
                handed_back += 1;
            }
        }
    }

    state.deny_read = new_deny_read;
    state.deny_write = new_deny_write;
    state.allow_write = new_allow_write;
    state.deny_identities = new_identities;
    save_state(&dir, &state)?;

    Ok(DeniesResponse {
        in_place,
        planted,
        laid,
        pushed_down,
        guarded,
        extras_skipped,
        ms: started.elapsed().as_millis() as u64,
        stands,
        handed_back,
    })
}

pub fn cmd_run(opts: &RunOptions) -> Result<i32, BackendError> {
    let validated = validate_run_options(opts)?;
    let Some(dir) = test_state_dir() else {
        return Err(BackendError::runtime(
            "Windows native sandbox run requires native Windows",
        ));
    };
    let state = load_state(&dir)?;
    if !state.provisioned {
        return Err(BackendError::runtime(
            "Sandbox user is not provisioned; run 'install' first",
        ));
    }
    // S2 & R3-P0-1: ALWAYS verify WFP is installed before spawning — INCLUDING under `--no-net`!
    if state.wfp_state != "installed" {
        return Err(BackendError::wfp(format!(
            "WFP sandbox filters are not installed (state: '{}'); run 'install' first",
            state.wfp_state
        )));
    }
    if let Some(ref requested_guid) = validated.sublayer_guid {
        verify_persisted_wfp_for_cannot_read(state.sublayer_guid.as_deref(), requested_guid)?;
    }
    // S2 & R1-C2: Fail closed when `--no-allow-loopback` conflicts with persisted `allow_loopback: true`,
    // or when an explicit `--no-net` installation still has loopback or proxy-range permit filters.
    enforce_loopback_policy_match(opts.allow_loopback, state.allow_loopback)?;
    enforce_no_net_wfp_policy(
        state.no_net,
        state.allow_loopback,
        state.proxy_port_range.is_some(),
    )?;

    let mut cmd = Command::new(&opts.program);
    cmd.args(&opts.args);
    // P2-5: Use trimmed & sanitized cwd
    if let Some(ref cwd) = validated.cwd {
        cmd.current_dir(cwd);
    }
    // P0-4 & S2: Scrub sensitive secrets (and NO_PROXY/proxy vars when disallowed) from child env
    for (k, _) in std::env::vars() {
        if is_sensitive_env_var(&k)
            || ((!opts.allow_loopback || opts.no_net) && k.eq_ignore_ascii_case("NO_PROXY"))
            || (opts.no_net
                && (k.eq_ignore_ascii_case("HTTP_PROXY")
                    || k.eq_ignore_ascii_case("HTTPS_PROXY")
                    || k.eq_ignore_ascii_case("ALL_PROXY")))
        {
            cmd.env_remove(&k);
        }
    }
    // R3-P1-4 & S2: Merge explicit --env KEY=VAL overrides (scrubbing secrets & disallowed proxy/NO_PROXY)
    for (k, v) in &opts.extra_env {
        if is_sensitive_env_var(k) {
            continue;
        }
        if (!opts.allow_loopback || opts.no_net) && k.eq_ignore_ascii_case("NO_PROXY") {
            continue;
        }
        if opts.no_net
            && (k.eq_ignore_ascii_case("HTTP_PROXY")
                || k.eq_ignore_ascii_case("HTTPS_PROXY")
                || k.eq_ignore_ascii_case("ALL_PROXY"))
        {
            continue;
        }
        cmd.env(k, v);
    }
    if !opts.no_net {
        if let Some(ref http) = validated.http_proxy {
            cmd.env("HTTP_PROXY", http);
            cmd.env("http_proxy", http);
        }
        if let Some(ref https) = validated.https_proxy {
            cmd.env("HTTPS_PROXY", https);
            cmd.env("https_proxy", https);
        }
        if opts.allow_loopback {
            cmd.env("NO_PROXY", "127.0.0.1,localhost");
        }
    }
    cmd.env("SRT_WIN_SANDBOXED", "1");
    cmd.env(
        "SRT_WIN_BLOCK_CLIPBOARD_READ",
        if opts.block_clipboard_read { "1" } else { "0" },
    );
    cmd.env(
        "SRT_WIN_BLOCK_CLIPBOARD_WRITE",
        if opts.block_clipboard_write { "1" } else { "0" },
    );
    cmd.env(
        "SRT_WIN_BLOCK_INPUT_INJECTION",
        if opts.block_input_injection { "1" } else { "0" },
    );

    let status = cmd
        .status()
        .map_err(|e| BackendError::runtime(format!("Failed to spawn '{}': {e}", opts.program)))?;
    Ok(status.code().unwrap_or(1))
}

pub fn cmd_apply_restricted_token(
    opts: &ApplyRestrictedTokenOptions,
) -> Result<i32, BackendError> {
    let (_cmdline, cwd) = validate_apply_restricted_token_options(opts)?;
    let Some(_dir) = test_state_dir() else {
        return Err(BackendError::runtime(
            "Windows native sandbox --apply-restricted-token requires native Windows",
        ));
    };
    let mut cmd = Command::new(&opts.program);
    cmd.args(&opts.args);
    if let Some(ref dir) = cwd {
        cmd.current_dir(dir);
    }
    cmd.env("SRT_WIN_RESTRICTED_TOKEN_APPLIED", "1");
    let status = cmd
        .status()
        .map_err(|e| BackendError::runtime(format!("Failed to spawn '{}': {e}", opts.program)))?;
    Ok(status.code().unwrap_or(1))
}

pub fn cmd_probe_mxc() -> Result<MxcProbeResponse, BackendError> {
    let Some(dir) = test_state_dir() else {
        return Ok(MxcProbeResponse {
            tier: "none".to_string(),
            needs_dacl_augmentation: true,
            probes: MxcProbes {
                base_container_supports_deny_paths: false,
                base_container_supports_identityless_loopback_proxy: false,
                base_container_supports_ingress_host_loopback_allow: false,
                ui_capabilities: MxcUiCapabilities {
                    can_block_clipboard_read: false,
                    can_block_clipboard_write: false,
                    can_block_input_injection: false,
                },
            },
            error: Some("Windows native sandbox requires native Windows".to_string()),
        });
    };
    let state = load_state(&dir)?;
    if state.provisioned {
        Ok(MxcProbeResponse {
            tier: "job-restricted".to_string(),
            needs_dacl_augmentation: true,
            probes: MxcProbes {
                base_container_supports_deny_paths: true,
                base_container_supports_identityless_loopback_proxy: true,
                base_container_supports_ingress_host_loopback_allow: state.allow_loopback,
                ui_capabilities: MxcUiCapabilities {
                    can_block_clipboard_read: true,
                    can_block_clipboard_write: true,
                    can_block_input_injection: true,
                },
            },
            error: None,
        })
    } else {
        Ok(MxcProbeResponse {
            tier: "none".to_string(),
            needs_dacl_augmentation: true,
            probes: MxcProbes {
                base_container_supports_deny_paths: false,
                base_container_supports_identityless_loopback_proxy: false,
                base_container_supports_ingress_host_loopback_allow: false,
                ui_capabilities: MxcUiCapabilities {
                    can_block_clipboard_read: false,
                    can_block_clipboard_write: false,
                    can_block_input_injection: false,
                },
            },
            error: Some("Sandbox not provisioned in test state".to_string()),
        })
    }
}

fn acl_holders_file_path(dir: &Path) -> PathBuf {
    dir.join("acl-holders.json")
}

fn load_acl_holders(dir: &Path) -> AclHoldersTable {
    let path = acl_holders_file_path(dir);
    std::fs::read_to_string(path)
        .map(|raw| AclHoldersTable::from_json(&raw))
        .unwrap_or_default()
}

fn save_acl_holders(dir: &Path, table: &AclHoldersTable) -> Result<(), BackendError> {
    std::fs::create_dir_all(dir)
        .map_err(|e| BackendError::runtime(format!("Failed to create test state dir: {e}")))?;
    std::fs::write(acl_holders_file_path(dir), table.to_json())
        .map_err(|e| BackendError::runtime(format!("Failed to write test ACL holders: {e}")))
}

fn is_macos_root_system_symlink(p: &Path) -> bool {
    cfg!(target_os = "macos")
        && (p == Path::new("/var") || p == Path::new("/tmp") || p == Path::new("/etc"))
}

fn reject_symlinks_except_macos_roots(path: &Path) -> Result<(), String> {
    for ancestor in path.ancestors() {
        if ancestor.as_os_str().is_empty() || is_macos_root_system_symlink(ancestor) {
            continue;
        }
        match std::fs::symlink_metadata(ancestor) {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    return Err(format!(
                        "Refusing path '{}': component '{}' is a symbolic link",
                        path.display(),
                        ancestor.display()
                    ));
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) if ancestor.parent().is_none() => {}
            Err(e) => {
                return Err(format!(
                    "Refusing path '{}': cannot inspect metadata of component '{}' ({e})",
                    path.display(),
                    ancestor.display()
                ));
            }
        }
    }
    Ok(())
}

/// Validates a path in `test-harness` mode (`SRT_WIN_TEST_STATE_DIR` on Unix), accepting
/// canonical Windows drive-rooted paths (`C:\...`), UNC literals (`\\server\share\...`), and
/// POSIX absolute paths (`/tmp/...`, `/Users/...`) used when `process.platform === 'win32'` is
/// simulated on Unix, while rejecting control chars, device prefixes, wildcards, and `..`.
fn sanitize_test_harness_fs_path(
    raw: &str,
    check_host_symlinks: bool,
) -> Result<(String, String), String> {
    for ch in raw.chars() {
        if ch == '\0' || ch.is_ascii_control() {
            return Err("Path must not contain NUL or control characters".to_string());
        }
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Path must not be empty".to_string());
    }
    if trimmed.contains('*') || trimmed.contains('?') {
        return Err(format!(
            "Path '{trimmed}' contains disallowed wildcard character"
        ));
    }

    if let Ok(win_clean) = sanitize_path(trimmed) {
        if check_host_symlinks {
            reject_symlinks_except_macos_roots(Path::new(&win_clean))?;
        }
        let key = normalize_windows_path_key(&win_clean);
        return Ok((key, win_clean));
    }

    let win_sep = trimmed.replace('/', "\\");
    if win_sep.starts_with("\\\\")
        && !win_sep.starts_with("\\\\?\\")
        && !win_sep.starts_with("\\\\.\\")
    {
        let unc_parts: Vec<&str> = win_sep[2..].split('\\').filter(|s| !s.is_empty()).collect();
        if unc_parts.len() >= 2 && !unc_parts.contains(&"..") && !check_host_symlinks {
            let clean = format!("\\\\{}", unc_parts.join("\\"));
            return Ok((clean.to_ascii_lowercase(), clean));
        }
    }

    if trimmed.starts_with('/') && !trimmed.starts_with("//") {
        let stripped = trimmed.trim_end_matches(['/', '\\']);
        let posix_clean = if stripped.is_empty() { "/" } else { stripped };
        let segments: Vec<&str> = posix_clean.split('/').filter(|s| !s.is_empty()).collect();
        if !segments.is_empty() && !segments.contains(&"..") {
            if check_host_symlinks {
                reject_symlinks_except_macos_roots(Path::new(posix_clean))?;
            }
            return Ok((posix_clean.to_string(), posix_clean.to_string()));
        }
    }

    Err(format!(
        "Path '{trimmed}' is not a valid absolute path for sandbox ACL operation"
    ))
}

pub fn cmd_user_trust_ca(cert_path: &str) -> Result<(), BackendError> {
    let Some(dir) = test_state_dir() else {
        return Err(BackendError::runtime(
            "Windows native sandbox user trust-ca requires native Windows",
        ));
    };
    check_test_fault_injection()?;
    let mut state = load_state(&dir)?;
    if !state.provisioned || !state.cred_present {
        return Err(BackendError::runtime(
            "Sandbox user is not provisioned; run 'install' first",
        ));
    }
    let (_, clean_path) =
        sanitize_test_harness_fs_path(cert_path, true).map_err(BackendError::validation)?;
    let mut raw_bytes = Vec::new();
    let file = std::fs::File::open(&clean_path).map_err(|e| {
        BackendError::runtime(format!("Failed to open CA certificate '{clean_path}': {e}"))
    })?;
    file.take((MAX_X509_CERT_BYTES + 1) as u64)
        .read_to_end(&mut raw_bytes)
        .map_err(|e| {
            BackendError::runtime(format!("Failed to read CA certificate '{clean_path}': {e}"))
        })?;
    let cert = parse_and_fingerprint_x509_cert(&raw_bytes).map_err(BackendError::validation)?;
    state.ca_cert_thumb = Some(cert.sha1_thumb_upper);
    state.ca_cert_pem = Some(cert.canonical_pem);
    save_state(&dir, &state)
}

pub fn cmd_acl_grant(
    opts: &AclHolderOptions,
    req: &AclGrantRequest,
) -> Result<(), BackendError> {
    let Some(dir) = test_state_dir() else {
        return Err(BackendError::runtime(
            "Windows native sandbox acl grant requires native Windows",
        ));
    };
    let state = load_state(&dir)?;
    validate_acl_holder_options(opts, state.real_user_sid.as_deref())?;
    if !state.provisioned {
        return Err(BackendError::runtime(
            "Sandbox user is not provisioned; run 'install' first",
        ));
    }
    let mut read_items = Vec::with_capacity(req.read.len());
    for raw in &req.read {
        read_items
            .push(sanitize_test_harness_fs_path(raw, false).map_err(BackendError::validation)?);
    }
    let mut write_items = Vec::with_capacity(req.write.len());
    for raw in &req.write {
        write_items
            .push(sanitize_test_harness_fs_path(raw, false).map_err(BackendError::validation)?);
    }
    let mut table = load_acl_holders(&dir);
    for (key, orig) in read_items {
        table.record_entry(&opts.sandbox_user_sid, opts.holder_pid, "GR", &key, &orig, false);
    }
    for (key, orig) in write_items {
        table.record_entry(&opts.sandbox_user_sid, opts.holder_pid, "GW", &key, &orig, false);
    }
    save_acl_holders(&dir, &table)
}

pub fn cmd_acl_revoke(opts: &AclHolderOptions) -> Result<Vec<AclPathOutcome>, BackendError> {
    let Some(dir) = test_state_dir() else {
        return Ok(Vec::new());
    };
    let state = load_state(&dir)?;
    validate_acl_holder_options(opts, state.real_user_sid.as_deref())?;
    let mut table = load_acl_holders(&dir);
    let steps = table.revoke_grants(&opts.sandbox_user_sid, opts.holder_pid);
    save_acl_holders(&dir, &table)?;
    Ok(steps.iter().map(RevokedGrantStep::to_outcome).collect())
}

pub fn cmd_acl_stamp(
    opts: &AclHolderOptions,
    req: &AclStampRequest,
) -> Result<(), BackendError> {
    let Some(dir) = test_state_dir() else {
        return Err(BackendError::runtime(
            "Windows native sandbox acl stamp requires native Windows",
        ));
    };
    let state = load_state(&dir)?;
    validate_acl_holder_options(opts, state.real_user_sid.as_deref())?;
    if !state.provisioned {
        return Err(BackendError::runtime(
            "Sandbox user is not provisioned; run 'install' first",
        ));
    }
    let mut dr_items = Vec::with_capacity(req.deny_read.len());
    for raw in &req.deny_read {
        dr_items.push(sanitize_test_harness_fs_path(raw, false).map_err(BackendError::validation)?);
    }
    let mut dw_items = Vec::with_capacity(req.deny_write.len());
    for raw in &req.deny_write {
        dw_items.push(sanitize_test_harness_fs_path(raw, false).map_err(BackendError::validation)?);
    }
    let mut table = load_acl_holders(&dir);
    for (key, orig) in dr_items {
        table.record_entry(&opts.sandbox_user_sid, opts.holder_pid, "DR", &key, &orig, false);
    }
    for (key, orig) in dw_items {
        table.record_entry(&opts.sandbox_user_sid, opts.holder_pid, "DW", &key, &orig, false);
    }
    save_acl_holders(&dir, &table)
}

pub fn cmd_acl_restore(opts: &AclHolderOptions) -> Result<Vec<AclPathOutcome>, BackendError> {
    let Some(dir) = test_state_dir() else {
        return Ok(Vec::new());
    };
    let state = load_state(&dir)?;
    validate_acl_holder_options(opts, state.real_user_sid.as_deref())?;
    let mut table = load_acl_holders(&dir);
    let steps = table.restore_stamps(&opts.sandbox_user_sid, opts.holder_pid);
    save_acl_holders(&dir, &table)?;
    Ok(steps.iter().map(RestoredStampStep::to_outcome).collect())
}

pub fn cmd_exec(opts: &ExecOptions) -> Result<i32, BackendError> {
    let run = &opts.run;
    reject_batch_script_program(&run.program).map_err(BackendError::validation)?;
    if let Some(port) = run.proxy_port {
        validate_proxy_port(port).map_err(BackendError::validation)?;
    }
    if let Some(ref guid) = run.sublayer_guid {
        validate_guid(guid).map_err(BackendError::validation)?;
    }
    let explicit_http = match run.http_proxy.as_deref() {
        Some(raw) => Some(validate_proxy_url(raw).map_err(BackendError::validation)?),
        None => None,
    };
    let explicit_https = match run.https_proxy.as_deref() {
        Some(raw) => Some(validate_proxy_url(raw).map_err(BackendError::validation)?),
        None => None,
    };
    for (k, v) in &run.extra_env {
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
    let _cmdline =
        build_windows_command_line(&run.program, &run.args).map_err(BackendError::validation)?;

    let Some(dir) = test_state_dir() else {
        if let Some(ref raw_cwd) = run.cwd {
            sanitize_path(raw_cwd).map_err(BackendError::validation)?;
        }
        return Err(BackendError::runtime(
            "Windows native sandbox exec requires native Windows",
        ));
    };
    let validated_cwd = match run.cwd.as_deref() {
        Some(raw_cwd) => {
            let (_, clean) =
                sanitize_test_harness_fs_path(raw_cwd, true).map_err(BackendError::validation)?;
            Some(clean)
        }
        None => None,
    };

    let state = load_state(&dir)?;
    if !state.provisioned {
        return Err(BackendError::runtime(
            "Sandbox user is not provisioned; run 'install' first",
        ));
    }
    if state.wfp_state != "installed" {
        return Err(BackendError::wfp(format!(
            "WFP sandbox filters are not installed (state: '{}'); run 'install' first",
            state.wfp_state
        )));
    }
    if let Some(ref requested_guid) = run.sublayer_guid {
        verify_persisted_wfp_for_cannot_read(state.sublayer_guid.as_deref(), requested_guid)?;
    }
    enforce_loopback_policy_match(run.allow_loopback, state.allow_loopback)?;
    enforce_no_net_wfp_policy(
        state.no_net,
        state.allow_loopback,
        state.proxy_port_range.is_some(),
    )?;

    let per_exec_holder = if !opts.deny_read.is_empty() || !opts.deny_write.is_empty() {
        let sb_sid = state.effective_sandbox_sid().ok_or_else(|| {
            BackendError::runtime("Sandbox user SID unavailable in test state")
        })?;
        let holder = AclHolderOptions {
            holder_pid: std::process::id(),
            sandbox_user_sid: sb_sid,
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

    let exec_result = (|| -> Result<i32, BackendError> {
        let mut cmd = Command::new(&run.program);
        cmd.args(&run.args);
        if let Some(ref cwd) = validated_cwd {
            cmd.current_dir(cwd);
        }
        for (k, _) in std::env::vars() {
            if is_sensitive_env_var(&k)
                || ((!run.allow_loopback || run.no_net) && k.eq_ignore_ascii_case("NO_PROXY"))
                || (run.no_net
                    && (k.eq_ignore_ascii_case("HTTP_PROXY")
                        || k.eq_ignore_ascii_case("HTTPS_PROXY")
                        || k.eq_ignore_ascii_case("ALL_PROXY")))
            {
                cmd.env_remove(&k);
            }
        }
        for (k, v) in &run.extra_env {
            if k.eq_ignore_ascii_case("SRT_WIN_SANDBOX_PASSWORD") {
                continue;
            }
            if (!run.allow_loopback || run.no_net) && k.eq_ignore_ascii_case("NO_PROXY") {
                continue;
            }
            if run.no_net
                && (k.eq_ignore_ascii_case("HTTP_PROXY")
                    || k.eq_ignore_ascii_case("HTTPS_PROXY")
                    || k.eq_ignore_ascii_case("ALL_PROXY"))
            {
                continue;
            }
            cmd.env(k, v);
        }
        let default_url = run
            .proxy_port
            .map(|port| format!("http://127.0.0.1:{port}"));
        if !run.no_net {
            if let Some(http) = explicit_http.or_else(|| default_url.clone()) {
                cmd.env("HTTP_PROXY", &http);
                cmd.env("http_proxy", &http);
            }
            if let Some(https) = explicit_https.or(default_url) {
                cmd.env("HTTPS_PROXY", &https);
                cmd.env("https_proxy", &https);
            }
        }
        cmd.env("SRT_WIN_SANDBOXED", "1");
        let status = cmd.status().map_err(|e| {
            BackendError::runtime(format!("Failed to spawn '{}': {e}", run.program))
        })?;
        Ok(status.code().unwrap_or(1))
    })();

    if let Some(holder) = per_exec_holder {
        let _ = cmd_acl_restore(&holder);
    }

    exec_result
}
