use super::common::*;
use super::win_ffi::*;
use crate::protocol::{json_escape_string, parse_json, JsonValue};
use crate::security::{
    build_windows_command_line, canonicalize_path_best_effort, parse_and_fingerprint_x509_cert,
    quote_windows_arg, reject_symlinks_and_reparse_points, sanitize_path,
    validate_sandbox_username, validate_windows_sid, DEFAULT_SANDBOX_USERNAME, MAX_X509_CERT_BYTES,
};
use std::ffi::c_void;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::ptr;

#[derive(Debug, Clone)]
pub(super) struct WfpPersistedConfig {
    pub sandbox_user: Option<String>,
    pub sublayer_guid: Option<String>,
    pub allow_loopback: bool,
    pub no_net: bool,
    pub proxy_port_range: Option<[u16; 2]>,
    pub real_user_sid: Option<String>,
}

/// S1: Resolve Windows `ProgramData` directory via Win32 `SHGetKnownFolderPath(FOLDERID_ProgramData)`
/// instead of trusting mutable `ProgramData` / `PROGRAMDATA` / `LOCALAPPDATA` env vars.
fn resolve_trusted_program_data_dir() -> PathBuf {
    unsafe {
        let mut wide_path: Lpwstr = ptr::null_mut();
        let hr = SHGetKnownFolderPath(
            &FOLDERID_PROGRAM_DATA,
            KF_FLAG_DEFAULT,
            ptr::null_mut(),
            &mut wide_path,
        );
        if hr == 0 && !wide_path.is_null() {
            let resolved = wide_ptr_to_string(wide_path);
            CoTaskMemFree(wide_path as *mut c_void);
            if let Ok(clean) = sanitize_path(&resolved) {
                return PathBuf::from(clean);
            }
        } else if !wide_path.is_null() {
            CoTaskMemFree(wide_path as *mut c_void);
        }
    }
    PathBuf::from(r"C:\ProgramData")
}

/// S1: Resolve Windows `System32` directory via Win32 `GetSystemDirectoryW` instead of
/// trusting mutable `SystemRoot` / `WINDIR` env vars.
fn resolve_trusted_system32_dir() -> Result<PathBuf, BackendError> {
    unsafe {
        let mut buf = vec![0u16; 260];
        let mut len = GetSystemDirectoryW(buf.as_mut_ptr(), buf.len() as Dword) as usize;
        if len == 0 {
            return Err(BackendError::runtime(format!(
                "GetSystemDirectoryW failed with error {}",
                GetLastError()
            )));
        }
        if len >= buf.len() {
            buf.resize(len + 1, 0);
            len = GetSystemDirectoryW(buf.as_mut_ptr(), buf.len() as Dword) as usize;
            if len == 0 || len >= buf.len() {
                return Err(BackendError::runtime(format!(
                    "GetSystemDirectoryW retry failed with error {}",
                    GetLastError()
                )));
            }
        }
        let sys_dir = String::from_utf16_lossy(&buf[..len]);
        let sanitized = sanitize_path(&sys_dir).map_err(BackendError::runtime)?;
        let path = PathBuf::from(sanitized);
        reject_symlinks_and_reparse_points(&path).map_err(BackendError::validation)?;
        Ok(path)
    }
}

/// S1: Resolve the current user's profile directory via Win32 `GetUserProfileDirectoryW`
/// instead of trusting mutable `USERPROFILE` env var.
pub(super) fn resolve_trusted_user_profile_dir() -> Option<String> {
    unsafe {
        let mut token: Handle = ptr::null_mut();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == FALSE
            || token.is_null()
        {
            return None;
        }
        let _guard = OwnedHandle(token);
        let mut needed: Dword = 0;
        let _ = GetUserProfileDirectoryW(token, ptr::null_mut(), &mut needed);
        if needed == 0 {
            return None;
        }
        let mut buf = vec![0u16; needed as usize];
        if GetUserProfileDirectoryW(token, buf.as_mut_ptr(), &mut needed) == FALSE {
            return None;
        }
        let trimmed = wide_ptr_to_string(buf.as_ptr());
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed)
        }
    }
}

pub(super) fn state_dir() -> PathBuf {
    #[cfg(any(debug_assertions, feature = "test-harness"))]
    if let Ok(dir) = std::env::var("SRT_WIN_TEST_STATE_DIR") {
        if !dir.trim().is_empty() {
            return PathBuf::from(dir);
        }
    }
    resolve_trusted_program_data_dir().join(CANONICAL_STATE_DIR_NAME)
}

pub(super) fn configured_sandbox_username() -> Result<String, BackendError> {
    if let Some(persisted_user) = load_wfp_config().and_then(|c| c.sandbox_user) {
        if validate_sandbox_username(&persisted_user).is_ok() {
            return Ok(persisted_user);
        }
    }
    #[cfg(any(debug_assertions, feature = "test-harness"))]
    if let Ok(raw) = std::env::var("SRT_WIN_SANDBOX_USER") {
        let trimmed = raw.trim().to_string();
        if !trimmed.is_empty() {
            validate_sandbox_username(&trimmed).map_err(BackendError::validation)?;
            return Ok(trimmed);
        }
    }
    Ok(DEFAULT_SANDBOX_USERNAME.to_string())
}

/// S1: Open an existing directory with `FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS`
/// and verify on the live kernel handle that it is a real directory and NOT an NTFS reparse point.
fn verify_dir_handle_not_reparse(dir: &Path) -> Result<(), BackendError> {
    let wide = to_wide_null(&dir.to_string_lossy());
    unsafe {
        let h = CreateFileW(
            wide.as_ptr(),
            READ_CONTROL,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            ptr::null(),
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
            ptr::null_mut(),
        );
        if h == INVALID_HANDLE_VALUE || h.is_null() {
            return Err(BackendError::runtime(format!(
                "Failed to open state directory '{}' for reparse verification (error {})",
                dir.display(),
                GetLastError()
            )));
        }
        let _guard = OwnedHandle(h);
        let mut info: ByHandleFileInformation = std::mem::zeroed();
        if GetFileInformationByHandle(h, &mut info) == FALSE {
            return Err(BackendError::runtime(format!(
                "GetFileInformationByHandle failed for '{}' (error {})",
                dir.display(),
                GetLastError()
            )));
        }
        if (info.dw_file_attributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            return Err(BackendError::validation(format!(
                "Refusing state directory '{}': target is an NTFS reparse point / junction",
                dir.display()
            )));
        }
        if (info.dw_file_attributes & FILE_ATTRIBUTE_DIRECTORY) == 0 {
            return Err(BackendError::validation(format!(
                "Refusing state directory '{}': target is not a directory",
                dir.display()
            )));
        }
    }
    Ok(())
}

/// H1: Converts a trusted constant well-known Windows SID (e.g. `S-1-5-32-544` Administrators
/// or `S-1-16-8192` Medium Mandatory Level) into an 8-byte aligned `OwnedSid`.
pub(super) fn well_known_sid_to_owned_sid(sid_str: &str) -> Result<OwnedSid, BackendError> {
    let wide = to_wide_null(sid_str);
    unsafe {
        let mut raw_sid: *mut c_void = ptr::null_mut();
        if ConvertStringSidToSidW(wide.as_ptr(), &mut raw_sid) == FALSE || raw_sid.is_null() {
            return Err(BackendError::runtime(format!(
                "ConvertStringSidToSidW failed for well-known SID '{sid_str}' with error {}",
                GetLastError()
            )));
        }
        let _guard = OwnedLocalAlloc(raw_sid);
        let sid_len = GetLengthSid(raw_sid);
        if sid_len == 0 {
            return Err(BackendError::runtime(format!(
                "GetLengthSid returned 0 for well-known SID '{sid_str}'"
            )));
        }
        let u64_len = (sid_len as usize).div_ceil(std::mem::size_of::<u64>());
        let mut buf = vec![0u64; u64_len];
        ptr::copy_nonoverlapping(
            raw_sid as *const u8,
            buf.as_mut_ptr() as *mut u8,
            sid_len as usize,
        );
        Ok(OwnedSid {
            buf,
            byte_len: sid_len,
        })
    }
}

/// R1-M3: Enables a named privilege (e.g. `SeTakeOwnershipPrivilege` or `SeBackupPrivilege`)
/// on the current process token so elevated operations succeed against pre-created directories
/// whose DACL was stripped by an unprivileged user.
fn enable_process_privilege(privilege_name: &str) -> Result<(), BackendError> {
    let priv_w = to_wide_null(privilege_name);
    unsafe {
        let mut token: Handle = ptr::null_mut();
        if OpenProcessToken(
            GetCurrentProcess(),
            TOKEN_ADJUST_PRIVILEGES | TOKEN_QUERY,
            &mut token,
        ) == FALSE
        {
            return Err(BackendError::runtime(format!(
                "OpenProcessToken(TOKEN_ADJUST_PRIVILEGES) failed for '{privilege_name}' with error {}",
                GetLastError()
            )));
        }
        let _token_guard = OwnedHandle(token);

        let mut luid = Luid {
            low_part: 0,
            high_part: 0,
        };
        if LookupPrivilegeValueW(ptr::null(), priv_w.as_ptr(), &mut luid) == FALSE {
            return Err(BackendError::runtime(format!(
                "LookupPrivilegeValueW('{privilege_name}') failed with error {}",
                GetLastError()
            )));
        }

        let tp = TokenPrivileges {
            privilege_count: 1,
            privileges: [LuidAndAttributes {
                luid,
                attributes: SE_PRIVILEGE_ENABLED,
            }],
        };
        if AdjustTokenPrivileges(
            token,
            FALSE,
            &tp,
            0,
            ptr::null_mut(),
            ptr::null_mut(),
        ) == FALSE
        {
            return Err(BackendError::runtime(format!(
                "AdjustTokenPrivileges('{privilege_name}') failed with error {}",
                GetLastError()
            )));
        }
        let err = GetLastError();
        if err == ERROR_NOT_ALL_ASSIGNED {
            return Err(BackendError::runtime(format!(
                "Privilege '{privilege_name}' is not held by the current process token"
            )));
        }
    }
    Ok(())
}

/// H1 & R1-M3: Opens `dir` with `FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS`,
/// verifies on the live kernel handle that it is a real directory (not a reparse point/junction),
/// enables `SeTakeOwnershipPrivilege` (+ `SeBackupPrivilege`) and takes ownership to
/// `BUILTIN\Administrators` (`S-1-5-32-544`) when elevated, and verifies the owner is `SYSTEM`
/// (`S-1-5-18`) or `Administrators` (`S-1-5-32-544`) so a pre-existing directory created by an
/// unprivileged user never retains implicit `WRITE_DAC` or blocks install with a locked DACL.
fn take_and_verify_trusted_state_dir_owner(dir: &Path) -> Result<(), BackendError> {
    let elevated = is_process_elevated();
    if elevated {
        let _ = enable_process_privilege("SeTakeOwnershipPrivilege");
        let _ = enable_process_privilege("SeBackupPrivilege");
    }
    let desired_access = if elevated {
        READ_CONTROL | WRITE_OWNER
    } else {
        READ_CONTROL
    };
    let wide = to_wide_null(&dir.to_string_lossy());
    unsafe {
        let h = CreateFileW(
            wide.as_ptr(),
            desired_access,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            ptr::null(),
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
            ptr::null_mut(),
        );
        if h == INVALID_HANDLE_VALUE || h.is_null() {
            return Err(BackendError::runtime(format!(
                "Failed to open state directory '{}' for ownership verification (error {})",
                dir.display(),
                GetLastError()
            )));
        }
        let _guard = OwnedHandle(h);
        let mut info: ByHandleFileInformation = std::mem::zeroed();
        if GetFileInformationByHandle(h, &mut info) == FALSE {
            return Err(BackendError::runtime(format!(
                "GetFileInformationByHandle failed for '{}' (error {})",
                dir.display(),
                GetLastError()
            )));
        }
        if (info.dw_file_attributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            return Err(BackendError::validation(format!(
                "Refusing state directory '{}': target is an NTFS reparse point / junction",
                dir.display()
            )));
        }
        if (info.dw_file_attributes & FILE_ATTRIBUTE_DIRECTORY) == 0 {
            return Err(BackendError::validation(format!(
                "Refusing state directory '{}': target is not a directory",
                dir.display()
            )));
        }

        if elevated {
            let admin_sid = well_known_sid_to_owned_sid("S-1-5-32-544")?;
            let set_rc = SetSecurityInfo(
                h,
                SE_FILE_OBJECT,
                OWNER_SECURITY_INFORMATION,
                admin_sid.as_ptr(),
                ptr::null_mut(),
                ptr::null_mut(),
                ptr::null_mut(),
            );
            if set_rc != 0 {
                return Err(BackendError::runtime(format!(
                    "SetSecurityInfo(OWNER_SECURITY_INFORMATION) failed for '{}' (error {set_rc})",
                    dir.display()
                )));
            }
            let mut owner_sid: *mut c_void = ptr::null_mut();
            let mut sd: *mut c_void = ptr::null_mut();
            let get_rc = GetSecurityInfo(
                h,
                SE_FILE_OBJECT,
                OWNER_SECURITY_INFORMATION,
                &mut owner_sid,
                ptr::null_mut(),
                ptr::null_mut(),
                ptr::null_mut(),
                &mut sd,
            );
            let _sd_guard = OwnedLocalAlloc(sd);
            if get_rc != 0 {
                return Err(BackendError::runtime(format!(
                    "GetSecurityInfo(OWNER_SECURITY_INFORMATION) failed for '{}' (error {get_rc})",
                    dir.display()
                )));
            }
            let owner_str = sid_ptr_to_string(owner_sid).unwrap_or_default();
            if !is_trusted_state_dir_owner_sid(&owner_str) {
                return Err(BackendError::runtime(format!(
                    "Refusing state directory '{}': untrusted owner SID '{owner_str}' (expected SYSTEM or Administrators)",
                    dir.display()
                )));
            }
        }
    }
    Ok(())
}

pub(super) fn denies_state_dir() -> PathBuf {
    state_dir().join("denies")
}

pub(super) fn denies_state_file() -> PathBuf {
    denies_state_dir().join("denies.json")
}

pub(super) fn legacy_denies_state_file() -> PathBuf {
    state_dir().join("denies.json")
}

pub(super) fn harden_state_dir_acl(
    dir: &Path,
    real_user_sid: Option<&str>,
) -> Result<(), BackendError> {
    if is_process_elevated() {
        let _ = enable_process_privilege("SeTakeOwnershipPrivilege");
        let _ = enable_process_privilege("SeBackupPrivilege");
    }
    // S1 & H1: Reject symlinks and NTFS reparse points on target & ancestors BEFORE creating or invoking icacls.exe.
    reject_symlinks_and_reparse_points(dir).map_err(BackendError::validation)?;
    std::fs::create_dir_all(dir).map_err(|e| {
        BackendError::runtime(format!(
            "Failed to create state directory '{}': {e}",
            dir.display()
        ))
    })?;
    reject_symlinks_and_reparse_points(dir).map_err(BackendError::validation)?;
    let canon = canonicalize_path_best_effort(&dir.to_string_lossy())
        .map_err(BackendError::validation)?;
    reject_symlinks_and_reparse_points(&canon).map_err(BackendError::validation)?;
    verify_dir_handle_not_reparse(&canon)?;
    // H1: Take and verify SYSTEM/Administrators ownership on `%ProgramData%\sandbox-runtime`
    // BEFORE applying `/inheritance:r` so an unprivileged pre-creator never retains WRITE_DAC.
    take_and_verify_trusted_state_dir_owner(&canon)?;

    let icacls = icacls_exe_path()?;
    let dir_str = canon.to_string_lossy();
    let args = build_state_dir_icacls_args(&dir_str, real_user_sid);
    let status = Command::new(&icacls)
        .args(&args)
        .arg("/L")
        .status()
        .map_err(|e| {
            BackendError::runtime(format!(
                "Failed to invoke icacls.exe to harden state dir '{}': {e}",
                canon.display()
            ))
        })?;
    if !status.success() {
        return Err(BackendError::runtime(format!(
            "icacls.exe failed to harden state directory '{}' (exit {:?})",
            canon.display(),
            status.code()
        )));
    }

    // H1: Create and harden dedicated `denies` subdirectory owned by Administrators where the
    // validated real user has Modify-only `(OI)(CI)M` (no WRITE_DAC/WRITE_OWNER), keeping
    // `%ProgramData%\sandbox-runtime` (and `wfp-config.json`) strictly read-only to non-elevated users.
    let denies_dir = canon.join("denies");
    reject_symlinks_and_reparse_points(&denies_dir).map_err(BackendError::validation)?;
    std::fs::create_dir_all(&denies_dir).map_err(|e| {
        BackendError::runtime(format!(
            "Failed to create denies state subdirectory '{}': {e}",
            denies_dir.display()
        ))
    })?;
    reject_symlinks_and_reparse_points(&denies_dir).map_err(BackendError::validation)?;
    let canon_denies = canonicalize_path_best_effort(&denies_dir.to_string_lossy())
        .map_err(BackendError::validation)?;
    reject_symlinks_and_reparse_points(&canon_denies).map_err(BackendError::validation)?;
    take_and_verify_trusted_state_dir_owner(&canon_denies)?;
    let denies_dir_str = canon_denies.to_string_lossy();
    let denies_args = build_denies_subdir_icacls_args(&denies_dir_str, real_user_sid);
    let denies_status = Command::new(&icacls)
        .args(&denies_args)
        .arg("/L")
        .status()
        .map_err(|e| {
            BackendError::runtime(format!(
                "Failed to invoke icacls.exe to harden denies subdir '{}': {e}",
                canon_denies.display()
            ))
        })?;
    if !denies_status.success() {
        return Err(BackendError::runtime(format!(
            "icacls.exe failed to harden denies subdir '{}' (exit {:?})",
            canon_denies.display(),
            denies_status.code()
        )));
    }
    Ok(())
}

/// S1: Atomically writes `content` to `target` without following any symlink or reparse point.
pub(super) fn write_state_file_safely(target: &Path, content: &str) -> Result<(), BackendError> {
    reject_symlinks_and_reparse_points(target).map_err(BackendError::validation)?;
    let parent = target.parent().ok_or_else(|| {
        BackendError::validation(format!("State file '{}' has no parent directory", target.display()))
    })?;
    verify_dir_handle_not_reparse(parent)?;
    let mut rand_bytes = [0u8; 8];
    let rng_rc = unsafe {
        BCryptGenRandom(
            ptr::null_mut(),
            rand_bytes.as_mut_ptr(),
            rand_bytes.len() as Dword,
            BCRYPT_USE_SYSTEM_PREFERRED_RNG,
        )
    };
    let nonce: u64 = if rng_rc == 0 {
        u64::from_le_bytes(rand_bytes)
    } else {
        std::process::id() as u64
    };
    let tmp_name = format!(
        ".{}.tmp.{}.{:016x}",
        target
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("state"),
        std::process::id(),
        nonce
    );
    let tmp_path = parent.join(tmp_name);
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&tmp_path)
        .map_err(|e| {
            BackendError::runtime(format!(
                "Failed to create temporary state file '{}': {e}",
                tmp_path.display()
            ))
        })?;
    if let Err(e) = file.write_all(content.as_bytes()).and_then(|_| file.sync_all()) {
        drop(file);
        let _ = std::fs::remove_file(&tmp_path);
        return Err(BackendError::runtime(format!(
            "Failed to write temporary state file '{}': {e}",
            tmp_path.display()
        )));
    }
    drop(file);
    reject_symlinks_and_reparse_points(target).map_err(|e| {
        let _ = std::fs::remove_file(&tmp_path);
        BackendError::validation(e)
    })?;
    if let Err(e) = std::fs::rename(&tmp_path, target) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(BackendError::runtime(format!(
            "Failed to replace state file '{}': {e}",
            target.display()
        )));
    }
    Ok(())
}

pub(super) fn wfp_config_file() -> PathBuf {
    state_dir().join("wfp-config.json")
}

pub(super) fn save_wfp_config(opts: &InstallOptions) -> Result<(), BackendError> {
    let dir = state_dir();
    let real_sid = opts
        .real_user_sid
        .clone()
        .or_else(current_user_sid)
        .filter(|sid| validate_windows_sid(sid).is_ok());
    harden_state_dir_acl(&dir, real_sid.as_deref())?;
    let effective_allow_loopback = opts.allow_loopback && !opts.no_net;
    let install_proxy_filters = should_install_proxy_loopback_filters(
        effective_allow_loopback,
        opts.no_net,
        opts.proxy_port_range_explicit,
    );
    let proxy_range_json = if install_proxy_filters {
        format!("[{},{}]", opts.proxy_port_range[0], opts.proxy_port_range[1])
    } else {
        "null".to_string()
    };
    let real_sid_json = match real_sid.as_deref() {
        Some(sid) => json_escape_string(sid),
        None => "null".to_string(),
    };
    let json = format!(
        "{{\"sandboxUser\":{},\"sublayerGuid\":{},\"allowLoopback\":{},\"noNet\":{},\"proxyPortRange\":{},\"realUserSid\":{}}}",
        json_escape_string(&opts.sandbox_user),
        json_escape_string(&opts.sublayer_guid),
        effective_allow_loopback,
        opts.no_net,
        proxy_range_json,
        real_sid_json,
    );
    write_state_file_safely(&wfp_config_file(), &json)
}

pub(super) fn load_wfp_config() -> Option<WfpPersistedConfig> {
    let cfg_path = wfp_config_file();
    if reject_symlinks_and_reparse_points(&cfg_path).is_err() {
        return None;
    }
    let raw = std::fs::read_to_string(&cfg_path).ok()?;
    let val = parse_json(&raw).ok()?;
    let map = val.as_object()?;
    let sandbox_user = map
        .get("sandboxUser")
        .and_then(JsonValue::as_str)
        .map(ToString::to_string);
    let sublayer_guid = map
        .get("sublayerGuid")
        .and_then(JsonValue::as_str)
        .map(ToString::to_string);
    let allow_loopback = map
        .get("allowLoopback")
        .and_then(JsonValue::as_bool)
        .unwrap_or(false);
    let no_net = map
        .get("noNet")
        .and_then(JsonValue::as_bool)
        .unwrap_or(false);
    let proxy_port_range = map
        .get("proxyPortRange")
        .and_then(JsonValue::as_array)
        .and_then(|arr| {
            if arr.len() == 2 {
                let s = arr[0].as_u64().and_then(|v| u16::try_from(v).ok())?;
                let e = arr[1].as_u64().and_then(|v| u16::try_from(v).ok())?;
                Some([s, e])
            } else {
                None
            }
        });
    let real_user_sid = map
        .get("realUserSid")
        .and_then(JsonValue::as_str)
        .filter(|sid| validate_windows_sid(sid).is_ok())
        .map(ToString::to_string);
    Some(WfpPersistedConfig {
        sandbox_user,
        sublayer_guid,
        allow_loopback,
        no_net,
        proxy_port_range,
        real_user_sid,
    })
}

pub(super) fn is_process_elevated() -> bool {
    unsafe {
        let mut token: Handle = ptr::null_mut();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == FALSE {
            return false;
        }
        let _guard = OwnedHandle(token);
        let mut elevation = TokenElevation {
            token_is_elevated: 0,
        };
        let mut ret_len: Dword = 0;
        if GetTokenInformation(
            token,
            TOKEN_ELEVATION_INFO_CLASS,
            &mut elevation as *mut TokenElevation as *mut c_void,
            std::mem::size_of::<TokenElevation>() as Dword,
            &mut ret_len,
        ) == FALSE
        {
            return false;
        }
        elevation.token_is_elevated != 0
    }
}

pub(super) fn self_elevate_with_uac(subcommand_args: &[String]) -> Result<i32, BackendError> {
    let exe_path = std::env::current_exe().map_err(|e| {
        BackendError::runtime(format!("Failed to resolve current executable for UAC: {e}"))
    })?;
    let exe_w = to_wide_null(&exe_path.to_string_lossy());
    let verb_w = to_wide_null("runas");
    let params_str = subcommand_args
        .iter()
        .map(|a| quote_windows_arg(a))
        .collect::<Vec<_>>()
        .join(" ");
    let params_w = to_wide_null(&params_str);

    unsafe {
        let mut sei: ShellExecuteInfoW = std::mem::zeroed();
        sei.cb_size = std::mem::size_of::<ShellExecuteInfoW>() as Dword;
        sei.f_mask = SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NO_CONSOLE;
        sei.lp_verb = verb_w.as_ptr();
        sei.lp_file = exe_w.as_ptr();
        sei.lp_parameters = params_w.as_ptr();
        sei.n_show = SW_HIDE;

        if ShellExecuteExW(&mut sei) == FALSE {
            let err = GetLastError();
            if err == ERROR_CANCELLED {
                return Err(BackendError::uac_cancelled(
                    "Administrator elevation (UAC) was cancelled by the user",
                ));
            }
            return Err(BackendError::runtime(format!(
                "ShellExecuteExW UAC elevation failed with error {err}"
            )));
        }

        if sei.h_process.is_null() {
            return Err(BackendError::runtime(
                "ShellExecuteExW succeeded without returning a child process handle",
            ));
        }
        let _proc_guard = OwnedHandle(sei.h_process);
        WaitForSingleObject(sei.h_process, INFINITE);
        let mut exit_code: Dword = 1;
        if GetExitCodeProcess(sei.h_process, &mut exit_code) == FALSE {
            return Err(BackendError::runtime(format!(
                "GetExitCodeProcess on elevated helper failed with error {}",
                GetLastError()
            )));
        }
        Ok(exit_code as i32)
    }
}

pub(super) fn icacls_exe_path() -> Result<PathBuf, BackendError> {
    let sys32 = resolve_trusted_system32_dir()?;
    let exe = sys32.join("icacls.exe");
    reject_symlinks_and_reparse_points(&exe).map_err(BackendError::validation)?;
    if !exe.is_file() {
        return Err(BackendError::runtime(format!(
            "System icacls.exe not found at '{}'",
            exe.display()
        )));
    }
    Ok(exe)
}

pub(super) unsafe fn sid_ptr_to_string(sid_ptr: *const c_void) -> Option<String> {
    if sid_ptr.is_null() {
        return None;
    }
    let mut wide_sid: Lpwstr = ptr::null_mut();
    if ConvertSidToStringSidW(sid_ptr, &mut wide_sid) == FALSE || wide_sid.is_null() {
        return None;
    }
    let sid_str = wide_ptr_to_string(wide_sid);
    LocalFree(wide_sid as *mut c_void);
    Some(sid_str)
}

/// Queries `TOKEN_USER` into an 8-byte aligned `Vec<u64>` buffer (P1-6: avoids misaligned
/// pointer UB) and returns `(aligned_buffer, user_sid_ptr)`.
pub(super) unsafe fn query_token_user_buf(token: Handle) -> Option<(Vec<u64>, *mut c_void)> {
    let mut needed: Dword = 0;
    GetTokenInformation(
        token,
        TOKEN_USER_INFO_CLASS,
        ptr::null_mut(),
        0,
        &mut needed,
    );
    if (needed as usize) < std::mem::size_of::<TokenUser>() {
        return None;
    }
    let u64_len = (needed as usize).div_ceil(std::mem::size_of::<u64>());
    let mut buf = vec![0u64; u64_len];
    if GetTokenInformation(
        token,
        TOKEN_USER_INFO_CLASS,
        buf.as_mut_ptr() as *mut c_void,
        needed,
        &mut needed,
    ) == FALSE
    {
        return None;
    }
    if (needed as usize) < std::mem::size_of::<TokenUser>() {
        return None;
    }
    let tu: TokenUser = ptr::read_unaligned(buf.as_ptr() as *const TokenUser);
    if tu.user.sid.is_null() {
        return None;
    }
    Some((buf, tu.user.sid))
}

pub(super) fn current_user_sid() -> Option<String> {
    unsafe {
        let mut token: Handle = ptr::null_mut();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == FALSE {
            return None;
        }
        let _token_guard = OwnedHandle(token);
        let (_buf, sid_ptr) = query_token_user_buf(token)?;
        sid_ptr_to_string(sid_ptr)
    }
}

pub(super) fn lookup_account_sid(username: &str) -> Result<OwnedSid, BackendError> {
    validate_sandbox_username(username).map_err(BackendError::validation)?;
    let wide_user = to_wide_null(username);
    unsafe {
        let mut sid_len: Dword = 0;
        let mut domain_len: Dword = 0;
        let mut sid_use: Dword = 0;
        let _ = LookupAccountNameW(
            ptr::null(),
            wide_user.as_ptr(),
            ptr::null_mut(),
            &mut sid_len,
            ptr::null_mut(),
            &mut domain_len,
            &mut sid_use,
        );
        if sid_len == 0 {
            return Err(BackendError::runtime(format!(
                "LookupAccountNameW failed for sandbox user '{}' with error {}",
                username,
                GetLastError()
            )));
        }
        let u64_len = (sid_len as usize).div_ceil(std::mem::size_of::<u64>());
        let mut sid_buf = vec![0u64; u64_len];
        let mut domain_buf = vec![0u16; domain_len.max(1) as usize];
        if LookupAccountNameW(
            ptr::null(),
            wide_user.as_ptr(),
            sid_buf.as_mut_ptr() as *mut c_void,
            &mut sid_len,
            domain_buf.as_mut_ptr(),
            &mut domain_len,
            &mut sid_use,
        ) == FALSE
        {
            return Err(BackendError::runtime(format!(
                "LookupAccountNameW failed for sandbox user '{}' with error {}",
                username,
                GetLastError()
            )));
        }
        Ok(OwnedSid {
            buf: sid_buf,
            byte_len: sid_len,
        })
    }
}

pub(super) fn resolve_sandbox_user_sid(username: &str) -> Result<String, BackendError> {
    let owned_sid = lookup_account_sid(username)?;
    let sid_str = unsafe { sid_ptr_to_string(owned_sid.as_ptr()) }.ok_or_else(|| {
        BackendError::runtime(format!(
            "ConvertSidToStringSidW failed for sandbox user '{username}'"
        ))
    })?;
    validate_windows_sid(&sid_str).map_err(BackendError::validation)?;
    Ok(sid_str)
}

pub(super) fn string_sid_to_owned_sid(sid_str: &str) -> Result<OwnedSid, BackendError> {
    validate_windows_sid(sid_str).map_err(BackendError::validation)?;
    let wide = to_wide_null(sid_str);
    unsafe {
        let mut raw_sid: *mut c_void = ptr::null_mut();
        if ConvertStringSidToSidW(wide.as_ptr(), &mut raw_sid) == FALSE || raw_sid.is_null() {
            return Err(BackendError::runtime(format!(
                "ConvertStringSidToSidW failed for '{sid_str}' with error {}",
                GetLastError()
            )));
        }
        let _guard = OwnedLocalAlloc(raw_sid);
        let sid_len = GetLengthSid(raw_sid);
        if sid_len == 0 {
            return Err(BackendError::runtime(format!(
                "GetLengthSid returned 0 for '{sid_str}'"
            )));
        }
        let u64_len = (sid_len as usize).div_ceil(std::mem::size_of::<u64>());
        let mut buf = vec![0u64; u64_len];
        ptr::copy_nonoverlapping(raw_sid as *const u8, buf.as_mut_ptr() as *mut u8, sid_len as usize);
        Ok(OwnedSid {
            buf,
            byte_len: sid_len,
        })
    }
}

pub(super) fn query_seclogon_state() -> String {
    unsafe {
        let scm = OpenSCManagerW(ptr::null(), ptr::null(), SC_MANAGER_CONNECT);
        if scm.is_null() {
            return "unknown".to_string();
        }
        let name = to_wide_null("seclogon");
        let mut svc = OpenServiceW(
            scm,
            name.as_ptr(),
            SERVICE_QUERY_STATUS | SERVICE_QUERY_CONFIG,
        );
        let can_query_config = !svc.is_null();
        if svc.is_null() {
            svc = OpenServiceW(scm, name.as_ptr(), SERVICE_QUERY_STATUS);
        }
        if svc.is_null() {
            CloseServiceHandle(scm);
            return "unknown".to_string();
        }

        if can_query_config {
            let mut needed: Dword = 0;
            let _ = QueryServiceConfigW(svc, ptr::null_mut(), 0, &mut needed);
            if needed > 0 && GetLastError() == ERROR_INSUFFICIENT_BUFFER {
                let u64_len = (needed as usize).div_ceil(std::mem::size_of::<u64>());
                let mut cfg_buf = vec![0u64; u64_len];
                if QueryServiceConfigW(
                    svc,
                    cfg_buf.as_mut_ptr() as *mut QueryServiceConfigW,
                    needed,
                    &mut needed,
                ) != FALSE
                {
                    let cfg = &*(cfg_buf.as_ptr() as *const QueryServiceConfigW);
                    if cfg.dw_start_type == SERVICE_DISABLED {
                        CloseServiceHandle(svc);
                        CloseServiceHandle(scm);
                        return "disabled".to_string();
                    }
                }
            }
        }

        let mut status: ServiceStatus = std::mem::zeroed();
        let ok = QueryServiceStatus(svc, &mut status);
        CloseServiceHandle(svc);
        CloseServiceHandle(scm);
        if ok == FALSE {
            return "unknown".to_string();
        }
        match status.dw_current_state {
            SERVICE_RUNNING => "running".to_string(),
            SERVICE_STOPPED => "stopped".to_string(),
            _ => "unknown".to_string(),
        }
    }
}

pub(super) fn check_sandbox_user_exists(username: &str) -> bool {
    let wide = to_wide_null(username);
    unsafe {
        let mut buf: *mut u8 = ptr::null_mut();
        let rc = NetUserGetInfo(ptr::null(), wide.as_ptr(), 0, &mut buf);
        if !buf.is_null() {
            NetApiBufferFree(buf as *mut c_void);
        }
        rc == NERR_SUCCESS
    }
}

/// Resolves localized Windows built-in group names for well-known privileged local groups
/// (`Administrators`, `Power Users`, `Backup Operators`, `Remote Desktop Users`,
/// `Account Operators`, `Server Operators`).
fn resolve_privileged_builtin_group_names() -> Vec<String> {
    const PRIVILEGED_GROUP_SIDS: &[&str] = &[
        "S-1-5-32-544", // Administrators
        "S-1-5-32-547", // Power Users
        "S-1-5-32-548", // Account Operators
        "S-1-5-32-549", // Server Operators
        "S-1-5-32-551", // Backup Operators
        "S-1-5-32-555", // Remote Desktop Users
    ];
    let mut names = vec!["administrators".to_string()];
    for sid_str in PRIVILEGED_GROUP_SIDS {
        let wide_sid = to_wide_null(sid_str);
        unsafe {
            let mut raw_sid: *mut c_void = ptr::null_mut();
            if ConvertStringSidToSidW(wide_sid.as_ptr(), &mut raw_sid) == FALSE
                || raw_sid.is_null()
            {
                continue;
            }
            let _guard = OwnedLocalAlloc(raw_sid);
            let mut name_len: Dword = 0;
            let mut domain_len: Dword = 0;
            let mut sid_use: Dword = 0;
            let _ = LookupAccountSidW(
                ptr::null(),
                raw_sid,
                ptr::null_mut(),
                &mut name_len,
                ptr::null_mut(),
                &mut domain_len,
                &mut sid_use,
            );
            if name_len == 0 {
                continue;
            }
            let mut name_buf = vec![0u16; name_len as usize];
            let mut domain_buf = vec![0u16; domain_len.max(1) as usize];
            if LookupAccountSidW(
                ptr::null(),
                raw_sid,
                name_buf.as_mut_ptr(),
                &mut name_len,
                domain_buf.as_mut_ptr(),
                &mut domain_len,
                &mut sid_use,
            ) != FALSE
            {
                let resolved = wide_ptr_to_string(name_buf.as_ptr()).to_ascii_lowercase();
                if !resolved.is_empty() && !names.contains(&resolved) {
                    names.push(resolved);
                }
            }
        }
    }
    names
}

/// S1: Verifies that an existing Windows local user account is truly an isolated Claude Code
/// sandbox account (not an Administrator, not a privileged local group member, not the current
/// interactive user, and stamped with `SANDBOX_ACCOUNT_COMMENT` + sandbox flags).
pub(super) fn verify_existing_sandbox_account_ownership(
    username: &str,
) -> Result<(), BackendError> {
    if let Ok(existing_sid) = resolve_sandbox_user_sid(username) {
        ensure_not_current_user_sid(&existing_sid, current_user_sid().as_deref())?;
    }
    let wide_user = to_wide_null(username);
    let (priv_level, flags, comment) = unsafe {
        let mut buf: *mut u8 = ptr::null_mut();
        let rc = NetUserGetInfo(ptr::null(), wide_user.as_ptr(), 1, &mut buf);
        if rc != NERR_SUCCESS || buf.is_null() {
            if !buf.is_null() {
                NetApiBufferFree(buf as *mut c_void);
            }
            return Err(BackendError::runtime(format!(
                "NetUserGetInfo(level 1) failed while verifying ownership of existing account '{username}' (code {rc})"
            )));
        }
        let info = &*(buf as *const UserInfo1);
        let priv_level = info.usri1_priv;
        let flags = info.usri1_flags;
        let comment = wide_ptr_to_string(info.usri1_comment);
        NetApiBufferFree(buf as *mut c_void);
        (priv_level, flags, comment)
    };

    let privileged_names = resolve_privileged_builtin_group_names();
    let is_privileged_member = unsafe {
        let mut buf: *mut u8 = ptr::null_mut();
        let mut entries_read: Dword = 0;
        let mut total_entries: Dword = 0;
        let rc = NetUserGetLocalGroups(
            ptr::null(),
            wide_user.as_ptr(),
            0,
            LG_INCLUDE_INDIRECT,
            &mut buf,
            MAX_PREFERRED_LENGTH,
            &mut entries_read,
            &mut total_entries,
        );
        if rc != NERR_SUCCESS {
            if !buf.is_null() {
                NetApiBufferFree(buf as *mut c_void);
            }
            return Err(BackendError::runtime(format!(
                "NetUserGetLocalGroups failed while verifying existing account '{username}' (code {rc}); failing closed"
            )));
        }
        let mut found_privileged = false;
        if !buf.is_null() && entries_read > 0 {
            let entries = std::slice::from_raw_parts(
                buf as *const LocalGroupUsersInfo0,
                entries_read as usize,
            );
            for entry in entries {
                let gname = wide_ptr_to_string(entry.lgrui0_name).to_ascii_lowercase();
                if privileged_names.iter().any(|p| p == &gname) {
                    found_privileged = true;
                    break;
                }
            }
        }
        if !buf.is_null() {
            NetApiBufferFree(buf as *mut c_void);
        }
        found_privileged
    };

    validate_existing_sandbox_account_metadata(
        username,
        priv_level,
        flags,
        &comment,
        is_privileged_member,
    )
}

pub(super) fn check_sandbox_cred_present(username: &str) -> bool {
    let target = to_wide_null(&cred_target_name(username));
    unsafe {
        let mut cred: *mut c_void = ptr::null_mut();
        if CredReadW(target.as_ptr(), CRED_TYPE_GENERIC, 0, &mut cred) != FALSE {
            if !cred.is_null() {
                CredFree(cred);
            }
            true
        } else {
            false
        }
    }
}

/// Reads the sandbox account password from Windows Credential Manager
/// (`ClaudeSandboxRuntime/<username>`), returning a NUL-terminated UTF-16 vector.
pub(super) fn read_sandbox_password(username: &str) -> Result<Vec<u16>, BackendError> {
    let target_str = cred_target_name(username);
    let target_w = to_wide_null(&target_str);
    unsafe {
        let mut cred_ptr: *mut c_void = ptr::null_mut();
        if CredReadW(target_w.as_ptr(), CRED_TYPE_GENERIC, 0, &mut cred_ptr) == FALSE
            || cred_ptr.is_null()
        {
            return Err(BackendError::runtime(format!(
                "Sandbox credential '{}' not found in Windows Credential Manager (error {})",
                target_str,
                GetLastError()
            )));
        }
        let cred = &*(cred_ptr as *const CredentialW);
        let blob_len = cred.credential_blob_size as usize;
        if cred.credential_blob.is_null() || blob_len == 0 || blob_len % 2 != 0 {
            CredFree(cred_ptr);
            return Err(BackendError::runtime(format!(
                "Sandbox credential '{target_str}' has an invalid password blob"
            )));
        }
        let raw_bytes = std::slice::from_raw_parts(cred.credential_blob, blob_len);
        let mut wide_pass: Vec<u16> = raw_bytes
            .chunks_exact(2)
            .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
            .collect();
        CredFree(cred_ptr);
        while wide_pass.last() == Some(&0) {
            wide_pass.pop();
        }
        if wide_pass.is_empty() {
            return Err(BackendError::runtime(format!(
                "Sandbox credential '{target_str}' contains an empty password"
            )));
        }
        wide_pass.push(0);
        Ok(wide_pass)
    }
}

fn generate_sandbox_password() -> Result<Vec<u16>, BackendError> {
    let mut raw = [0u8; 32];
    let status = unsafe {
        BCryptGenRandom(
            ptr::null_mut(),
            raw.as_mut_ptr(),
            raw.len() as Dword,
            BCRYPT_USE_SYSTEM_PREFERRED_RNG,
        )
    };
    if status != 0 {
        zeroize_u8(&mut raw);
        return Err(BackendError::runtime(format!(
            "BCryptGenRandom failed with NTSTATUS 0x{:08x}",
            status as u32
        )));
    }

    const UPPER: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZ";
    const LOWER: &[u8] = b"abcdefghijkmnopqrstuvwxyz";
    const DIGIT: &[u8] = b"23456789";
    const SYMBOL: &[u8] = b"!@#$%^&*-_=+";
    const ALL: &[u8] =
        b"ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%^&*-_=+";

    let mut pass_w: Vec<u16> = Vec::with_capacity(33);
    pass_w.push(UPPER[(raw[0] as usize) % UPPER.len()] as u16);
    pass_w.push(LOWER[(raw[1] as usize) % LOWER.len()] as u16);
    pass_w.push(DIGIT[(raw[2] as usize) % DIGIT.len()] as u16);
    pass_w.push(SYMBOL[(raw[3] as usize) % SYMBOL.len()] as u16);
    for &b in &raw[4..] {
        pass_w.push(ALL[(b as usize) % ALL.len()] as u16);
    }
    pass_w.push(0);
    zeroize_u8(&mut raw);
    Ok(pass_w)
}

fn write_sandbox_credential(username: &str, pass_w: &[u16]) -> Result<(), BackendError> {
    let mut target_w = to_wide_null(&cred_target_name(username));
    let mut user_w = to_wide_null(username);
    let mut comment_w = to_wide_null("Claude Code Windows Sandbox Runtime credential");
    let pass_no_nul = pass_w.strip_suffix(&[0]).unwrap_or(pass_w);
    let mut blob_bytes: Vec<u8> = Vec::with_capacity(pass_no_nul.len() * 2);
    for &w in pass_no_nul {
        blob_bytes.extend_from_slice(&w.to_le_bytes());
    }

    let cred = CredentialW {
        flags: 0,
        cred_type: CRED_TYPE_GENERIC,
        target_name: target_w.as_mut_ptr(),
        comment: comment_w.as_mut_ptr(),
        last_written: FileTime {
            dw_low_date_time: 0,
            dw_high_date_time: 0,
        },
        credential_blob_size: blob_bytes.len() as Dword,
        credential_blob: blob_bytes.as_mut_ptr(),
        persist: CRED_PERSIST_LOCAL_MACHINE,
        attribute_count: 0,
        attributes: ptr::null_mut(),
        target_alias: ptr::null_mut(),
        user_name: user_w.as_mut_ptr(),
    };

    let ok = unsafe { CredWriteW(&cred, 0) };
    let err = if ok == FALSE {
        unsafe { GetLastError() }
    } else {
        0
    };
    zeroize_u8(&mut blob_bytes);
    if ok == FALSE {
        return Err(BackendError::runtime(format!(
            "CredWriteW failed for sandbox user '{username}' with error {err}"
        )));
    }
    Ok(())
}

fn grant_interactive_logon_right(sandbox_sid: &OwnedSid) -> Result<(), BackendError> {
    unsafe {
        let mut obj_attr: LsaObjectAttributes = std::mem::zeroed();
        obj_attr.length = std::mem::size_of::<LsaObjectAttributes>() as Dword;
        let mut policy: Handle = ptr::null_mut();
        let open_status = LsaOpenPolicy(
            ptr::null(),
            &obj_attr,
            POLICY_CREATE_ACCOUNT | POLICY_LOOKUP_NAMES,
            &mut policy,
        );
        if open_status != STATUS_SUCCESS || policy.is_null() {
            return Err(BackendError::runtime(format!(
                "LsaOpenPolicy failed with NTSTATUS 0x{:08x}",
                open_status as u32
            )));
        }

        let mut right_w = to_wide_null("SeInteractiveLogonRight");
        let char_count = right_w.len().saturating_sub(1);
        let right_lsa = LsaUnicodeString {
            length: (char_count * 2) as u16,
            maximum_length: (right_w.len() * 2) as u16,
            buffer: right_w.as_mut_ptr(),
        };
        let add_status = LsaAddAccountRights(policy, sandbox_sid.as_ptr(), &right_lsa, 1);
        let _ = LsaClose(policy);
        if add_status != STATUS_SUCCESS {
            return Err(BackendError::runtime(format!(
                "LsaAddAccountRights(SeInteractiveLogonRight) failed with NTSTATUS 0x{:08x}",
                add_status as u32
            )));
        }
        Ok(())
    }
}

pub(super) fn provision_sandbox_user(username: &str) -> Result<(), BackendError> {
    if check_sandbox_user_exists(username) {
        // S1: Always verify existing account ownership BEFORE touching credentials,
        // logon rights, or calling NetUserSetInfo(1003).
        verify_existing_sandbox_account_ownership(username)?;
        if check_sandbox_cred_present(username) {
            let sid = lookup_account_sid(username)?;
            grant_interactive_logon_right(&sid)?;
            return Ok(());
        }
    }

    let mut pass_w = generate_sandbox_password()?;
    let mut name_w = to_wide_null(username);
    let mut comment_w = to_wide_null(SANDBOX_ACCOUNT_COMMENT);
    let mut parm_err: Dword = 0;

    let info = UserInfo1 {
        usri1_name: name_w.as_mut_ptr(),
        usri1_password: pass_w.as_mut_ptr(),
        usri1_password_age: 0,
        usri1_priv: USER_PRIV_USER,
        usri1_home_dir: ptr::null_mut(),
        usri1_comment: comment_w.as_mut_ptr(),
        usri1_flags: UF_SCRIPT
            | UF_NORMAL_ACCOUNT
            | UF_PASSWD_CANT_CHANGE
            | UF_DONT_EXPIRE_PASSWD,
        usri1_script_path: ptr::null_mut(),
    };

    let rc = unsafe {
        NetUserAdd(
            ptr::null(),
            1,
            &info as *const UserInfo1 as *const u8,
            &mut parm_err,
        )
    };

    if rc == NERR_USER_EXISTS {
        // S1: Re-verify account ownership right before resetting password via NetUserSetInfo(1003).
        if let Err(err) = verify_existing_sandbox_account_ownership(username) {
            zeroize_u16(&mut pass_w);
            return Err(err);
        }
        let pw_info = UserInfo1003 {
            usri1003_password: pass_w.as_mut_ptr(),
        };
        let set_rc = unsafe {
            NetUserSetInfo(
                ptr::null(),
                name_w.as_ptr(),
                1003,
                &pw_info as *const UserInfo1003 as *const u8,
                &mut parm_err,
            )
        };
        if set_rc != NERR_SUCCESS {
            zeroize_u16(&mut pass_w);
            return Err(BackendError::runtime(format!(
                "NetUserSetInfo failed for existing sandbox user '{username}' with code {set_rc} (parm_err {parm_err})"
            )));
        }
    } else if rc != NERR_SUCCESS {
        zeroize_u16(&mut pass_w);
        return Err(BackendError::runtime(format!(
            "NetUserAdd failed for sandbox user '{username}' with code {rc} (parm_err {parm_err})"
        )));
    }

    let cred_res = write_sandbox_credential(username, &pass_w);
    zeroize_u16(&mut pass_w);
    cred_res?;

    // R3-P0-5: Grant SeInteractiveLogonRight so LogonUserW(LOGON32_LOGON_INTERACTIVE)
    // succeeds without ERROR_LOGON_TYPE_NOT_GRANTED (1385).
    let sid = lookup_account_sid(username)?;
    grant_interactive_logon_right(&sid)
}

pub(super) fn logon_sandbox_user(username: &str) -> Result<OwnedHandle, BackendError> {
    let mut pass_w = read_sandbox_password(username)?;
    let user_w = to_wide_null(username);
    let domain_w = to_wide_null(".");
    let mut token: Handle = ptr::null_mut();
    let ok = unsafe {
        LogonUserW(
            user_w.as_ptr(),
            domain_w.as_ptr(),
            pass_w.as_ptr(),
            LOGON32_LOGON_INTERACTIVE,
            LOGON32_PROVIDER_DEFAULT,
            &mut token,
        )
    };
    let err = if ok == FALSE {
        unsafe { GetLastError() }
    } else {
        0
    };
    zeroize_u16(&mut pass_w);
    if ok == FALSE || token.is_null() {
        return Err(BackendError::runtime(format!(
            "LogonUserW failed for sandbox user '{username}' with error {err}"
        )));
    }
    Ok(OwnedHandle(token))
}

/// Creates a restricted token from `base_token` with `DISABLE_MAX_PRIVILEGE | WRITE_RESTRICTED`
/// (failing closed if `TOKEN_USER` cannot be queried), and lowers its Mandatory Integrity Level
/// to Low (`S-1-16-4096`) via `SetTokenInformation(TokenIntegrityLevel)` using an 8-byte-aligned
/// buffer holding `TokenMandatoryLabel` followed inline by the Low IL SID bytes (E5-P2-1).
pub(super) unsafe fn create_sandbox_restricted_token(
    base_token: Handle,
) -> Result<OwnedHandle, BackendError> {
    let (_user_buf, sid_ptr) = query_token_user_buf(base_token).ok_or_else(|| {
        BackendError::runtime(
            "GetTokenInformation(TokenUser) failed while creating WRITE_RESTRICTED sandbox token",
        )
    })?;
    let restrict_entry = SidAndAttributes {
        sid: sid_ptr,
        attributes: 0,
    };
    let mut restricted_token: Handle = ptr::null_mut();
    let ok = CreateRestrictedToken(
        base_token,
        DISABLE_MAX_PRIVILEGE | WRITE_RESTRICTED,
        0,
        ptr::null(),
        0,
        ptr::null(),
        1,
        &restrict_entry as *const SidAndAttributes as *const c_void,
        &mut restricted_token,
    );
    if ok == FALSE || restricted_token.is_null() {
        return Err(BackendError::runtime(format!(
            "CreateRestrictedToken failed with error {}",
            GetLastError()
        )));
    }
    let owned = OwnedHandle(restricted_token);

    // Lower Mandatory Integrity Level to Low (S-1-16-4096).
    // E5-P2-1: Allocate an 8-byte-aligned Vec<u64> holding TokenMandatoryLabel + inline SID
    // bytes so SetTokenInformation never reads past a stack-allocated struct.
    let low_il_w = to_wide_null("S-1-16-4096");
    let mut low_sid: *mut c_void = ptr::null_mut();
    if ConvertStringSidToSidW(low_il_w.as_ptr(), &mut low_sid) == FALSE || low_sid.is_null() {
        return Err(BackendError::runtime(format!(
            "ConvertStringSidToSidW(S-1-16-4096) failed with error {}",
            GetLastError()
        )));
    }
    let sid_len = GetLengthSid(low_sid) as usize;
    if sid_len == 0 {
        LocalFree(low_sid);
        return Err(BackendError::runtime(
            "GetLengthSid(S-1-16-4096) returned 0",
        ));
    }
    let tml_size = std::mem::size_of::<TokenMandatoryLabel>();
    let total_bytes = tml_size + sid_len;
    let u64_len = total_bytes.div_ceil(std::mem::size_of::<u64>());
    let mut tml_buf = vec![0u64; u64_len];
    let base_ptr = tml_buf.as_mut_ptr() as *mut u8;
    let inline_sid_ptr = base_ptr.add(tml_size);
    ptr::copy_nonoverlapping(low_sid as *const u8, inline_sid_ptr, sid_len);
    LocalFree(low_sid);

    ptr::write(
        base_ptr as *mut TokenMandatoryLabel,
        TokenMandatoryLabel {
            label: SidAndAttributes {
                sid: inline_sid_ptr as *mut c_void,
                attributes: SE_GROUP_INTEGRITY,
            },
        },
    );
    let set_ok = SetTokenInformation(
        owned.0,
        TOKEN_INTEGRITY_LEVEL_INFO_CLASS,
        tml_buf.as_ptr() as *const c_void,
        total_bytes as Dword,
    );
    let set_err = if set_ok == FALSE { GetLastError() } else { 0 };
    if set_ok == FALSE {
        return Err(BackendError::runtime(format!(
            "SetTokenInformation(TokenIntegrityLevel=Low) failed with error {set_err}"
        )));
    }

    Ok(owned)
}

pub(super) fn ca_trust_state_file() -> PathBuf {
    denies_state_dir().join("ca-trust.json")
}

pub(super) fn acl_holders_state_file() -> PathBuf {
    denies_state_dir().join("acl-holders.json")
}

pub(super) fn load_ca_trust_record() -> (Option<String>, Option<String>) {
    let path = ca_trust_state_file();
    if reject_symlinks_and_reparse_points(&path).is_err() {
        return (None, None);
    }
    let Ok(raw) = std::fs::read_to_string(&path) else {
        return (None, None);
    };
    let Ok(val) = parse_json(&raw) else {
        return (None, None);
    };
    let Some(map) = val.as_object() else {
        return (None, None);
    };
    let thumb = map
        .get("caCertThumb")
        .and_then(JsonValue::as_str)
        .map(ToString::to_string);
    let pem = map
        .get("caCertPem")
        .and_then(JsonValue::as_str)
        .map(ToString::to_string);
    (thumb, pem)
}

pub(super) fn clear_ca_trust_record() {
    let path = ca_trust_state_file();
    if reject_symlinks_and_reparse_points(&path).is_ok() {
        let _ = std::fs::remove_file(path);
    }
}

pub fn cmd_user_trust_ca(cert_path: &str) -> Result<(), BackendError> {
    let clean_path = sanitize_path(cert_path).map_err(BackendError::validation)?;
    let cert_ref = Path::new(&clean_path);
    reject_symlinks_and_reparse_points(cert_ref).map_err(BackendError::validation)?;
    let canon = canonicalize_path_best_effort(&clean_path).map_err(BackendError::validation)?;
    reject_symlinks_and_reparse_points(&canon).map_err(BackendError::validation)?;
    let canon_str = canon.to_string_lossy().into_owned();

    let sandbox_user = configured_sandbox_username()?;
    if !check_sandbox_user_exists(&sandbox_user) || !check_sandbox_cred_present(&sandbox_user) {
        return Err(BackendError::runtime(format!(
            "Sandbox user '{sandbox_user}' is not provisioned or credentials are missing; run 'srt-win install' first"
        )));
    }
    let sandbox_sid = resolve_sandbox_user_sid(&sandbox_user)?;
    ensure_not_current_user_sid(&sandbox_sid, current_user_sid().as_deref())?;

    let mut raw_bytes = Vec::new();
    let file = std::fs::File::open(&canon).map_err(|e| {
        BackendError::runtime(format!("Failed to open CA certificate '{canon_str}': {e}"))
    })?;
    file.take((MAX_X509_CERT_BYTES + 1) as u64)
        .read_to_end(&mut raw_bytes)
        .map_err(|e| {
            BackendError::runtime(format!("Failed to read CA certificate '{canon_str}': {e}"))
        })?;
    let cert = parse_and_fingerprint_x509_cert(&raw_bytes).map_err(BackendError::validation)?;

    let sys32 = resolve_trusted_system32_dir()?;
    let certutil = sys32.join("certutil.exe");
    reject_symlinks_and_reparse_points(&certutil).map_err(BackendError::validation)?;
    let certutil_str = certutil.to_string_lossy().into_owned();

    let icacls = icacls_exe_path()?;
    let sid_arg = format!("*{sandbox_sid}");
    let _ = Command::new(&icacls)
        .arg(&canon_str)
        .arg("/grant")
        .arg(format!("{sid_arg}:R"))
        .arg("/L")
        .status();

    let install_res = (|| -> Result<(), BackendError> {
        let cert_args = vec![
            "-user".to_string(),
            "-f".to_string(),
            "-addstore".to_string(),
            "Root".to_string(),
            canon_str.clone(),
        ];
        let cmdline =
            build_windows_command_line(&certutil_str, &cert_args).map_err(BackendError::validation)?;
        let app_w = to_wide_null(&certutil_str);
        let mut cmdline_w = to_wide_null(&cmdline);
        let mut pass_w = read_sandbox_password(&sandbox_user)?;
        let user_w = to_wide_null(&sandbox_user);
        let domain_w = to_wide_null(".");

        unsafe {
            let mut si: StartupInfoW = std::mem::zeroed();
            si.cb = std::mem::size_of::<StartupInfoW>() as Dword;
            let mut pi: ProcessInformation = std::mem::zeroed();
            let created = CreateProcessWithLogonW(
                user_w.as_ptr(),
                domain_w.as_ptr(),
                pass_w.as_ptr(),
                LOGON_WITH_PROFILE,
                app_w.as_ptr(),
                cmdline_w.as_mut_ptr(),
                0,
                ptr::null(),
                ptr::null(),
                &si,
                &mut pi,
            );
            let create_err = if created == FALSE { GetLastError() } else { 0 };
            zeroize_u16(&mut pass_w);
            if created == FALSE {
                return Err(BackendError::runtime(format!(
                    "CreateProcessWithLogonW(certutil -user -addstore Root) failed with error {create_err}"
                )));
            }
            let _proc_guard = OwnedHandle(pi.h_process);
            let _thread_guard = OwnedHandle(pi.h_thread);
            WaitForSingleObject(pi.h_process, 45_000);
            let mut exit_code: Dword = 1;
            GetExitCodeProcess(pi.h_process, &mut exit_code);
            if exit_code != 0 {
                return Err(BackendError::runtime(format!(
                    "certutil -user -addstore Root exited with code {exit_code}"
                )));
            }
        }
        Ok(())
    })();

    let _ = Command::new(&icacls)
        .arg(&canon_str)
        .arg("/remove:g")
        .arg(&sid_arg)
        .arg("/L")
        .status();

    install_res?;

    let dir = denies_state_dir();
    if !dir.exists() {
        std::fs::create_dir_all(&dir).map_err(|e| {
            BackendError::runtime(format!(
                "Failed to create denies state directory '{}': {e}",
                dir.display()
            ))
        })?;
    }
    let record_json = format!(
        "{{\"caCertThumb\":{},\"caCertPem\":{}}}",
        json_escape_string(&cert.sha1_thumb_upper),
        json_escape_string(&cert.canonical_pem),
    );
    write_state_file_safely(&ca_trust_state_file(), &record_json)
}
