use super::common::*;
use super::win_account::*;
use super::win_ffi::*;
use crate::protocol::{
    AclGrantRequest, AclPathOutcome, AclStampRequest, DeniesRequest, DeniesResponse,
};
use crate::security::{
    canonicalize_path_best_effort, reject_symlinks_and_reparse_points, sanitize_path,
};
use std::collections::BTreeMap;
use std::ffi::c_void;
use std::path::Path;
use std::process::Command;
use std::ptr;
use std::time::{Duration, Instant};

struct FileAclInspection {
    identity: String,
    is_dir: bool,
    has_deny_read: bool,
    has_deny_write: bool,
}

/// S3: Opens `path` with `FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS`,
/// verifies on the kernel handle that it is NOT a reparse point, extracts the NTFS file
/// identity (`volume_serial:file_index_hi:file_index_lo`), and inspects its live DACL
/// for active `ACCESS_DENIED_ACE` entries matching `sandbox_sid`.
fn inspect_file_identity_and_deny_aces(
    path: &Path,
    sandbox_sid: &OwnedSid,
) -> Result<FileAclInspection, BackendError> {
    let wide = to_wide_null(&path.to_string_lossy());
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
                "Failed to open '{}' for NTFS identity/ACL inspection (error {})",
                path.display(),
                GetLastError()
            )));
        }
        let _handle_guard = OwnedHandle(h);
        let mut info: ByHandleFileInformation = std::mem::zeroed();
        if GetFileInformationByHandle(h, &mut info) == FALSE {
            return Err(BackendError::runtime(format!(
                "GetFileInformationByHandle failed for '{}' (error {})",
                path.display(),
                GetLastError()
            )));
        }
        if (info.dw_file_attributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            return Err(BackendError::validation(format!(
                "Refusing path '{}': target is an NTFS reparse point / junction",
                path.display()
            )));
        }
        let is_dir = (info.dw_file_attributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
        let identity = format!(
            "{:08x}:{:08x}:{:08x}",
            info.dw_volume_serial_number, info.n_file_index_high, info.n_file_index_low
        );

        let mut dacl: *mut c_void = ptr::null_mut();
        let mut sd: *mut c_void = ptr::null_mut();
        let sec_rc = GetSecurityInfo(
            h,
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            ptr::null_mut(),
            ptr::null_mut(),
            &mut dacl,
            ptr::null_mut(),
            &mut sd,
        );
        let _sd_guard = OwnedLocalAlloc(sd);
        if sec_rc != 0 || dacl.is_null() {
            return Ok(FileAclInspection {
                identity,
                is_dir,
                has_deny_read: false,
                has_deny_write: false,
            });
        }

        let mut size_info = AclSizeInformation {
            ace_count: 0,
            acl_bytes_in_use: 0,
            acl_bytes_free: 0,
        };
        if GetAclInformation(
            dacl,
            &mut size_info as *mut AclSizeInformation as *mut c_void,
            std::mem::size_of::<AclSizeInformation>() as Dword,
            ACL_SIZE_INFORMATION_CLASS,
        ) == FALSE
        {
            return Ok(FileAclInspection {
                identity,
                is_dir,
                has_deny_read: false,
                has_deny_write: false,
            });
        }

        let mut combined_deny_mask: Dword = 0;
        for idx in 0..size_info.ace_count {
            let mut ace_ptr: *mut c_void = ptr::null_mut();
            if GetAce(dacl, idx, &mut ace_ptr) == FALSE || ace_ptr.is_null() {
                continue;
            }
            let hdr = &*(ace_ptr as *const AceHeader);
            if hdr.ace_type != ACCESS_DENIED_ACE_TYPE || (hdr.ace_size as usize) < 12 {
                continue;
            }
            // M5: Reject INHERIT_ONLY_ACE (applies only to future children, not the directory itself)
            // and require (OI)(CI) on directories.
            if !deny_ace_applies_to_target(hdr.ace_flags, is_dir) {
                continue;
            }
            let deny_ace = ace_ptr as *const AccessDeniedAce;
            let sid_ptr = ptr::addr_of!((*deny_ace).sid_start) as *const c_void;
            if EqualSid(sid_ptr, sandbox_sid.as_ptr()) != FALSE {
                combined_deny_mask |= (*deny_ace).mask;
            }
        }

        Ok(FileAclInspection {
            identity,
            is_dir,
            has_deny_read: (combined_deny_mask & REQUIRED_DENY_READ_MASK)
                == REQUIRED_DENY_READ_MASK,
            has_deny_write: (combined_deny_mask & DENY_WRITE_ACCESS_MASK) == DENY_WRITE_ACCESS_MASK,
        })
    }
}

/// H1: Atomically verifies on a live non-reparse kernel handle that `path` is NOT an OS-protected
/// system path, NOT a reparse point, NOT owned by a privileged system principal (and matches
/// `expected_owner_sid` when provided), and currently carries an explicit `Low` (`S-1-16-4096`)
/// Mandatory Integrity Label — ONLY then raising the label to `Medium` (`S-1-16-8192`) directly
/// on the same handle via `SetSecurityInfo(LABEL_SECURITY_INFORMATION)`.
/// R1-H2: Verifies on a live kernel handle (without following symlinks/reparse points) that
/// `path` is NOT a protected OS system path and is owned by `expected_owner_sid` (never a
/// privileged/system SID like `BUILTIN\Administrators` `S-1-5-32-544` or another user) BEFORE
/// lowering its integrity level to Low on `allow_write`.
fn is_path_eligible_for_low_il(
    path: &Path,
    expected_owner_sid: Option<&str>,
) -> Result<bool, BackendError> {
    let path_str = path.to_string_lossy();
    if is_protected_system_path_for_il_restore(&path_str) {
        return Ok(false);
    }
    if reject_symlinks_and_reparse_points(path).is_err() {
        return Ok(false);
    }
    let wide = to_wide_null(&path_str);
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
            return Ok(false);
        }
        let _handle_guard = OwnedHandle(h);
        let mut info: ByHandleFileInformation = std::mem::zeroed();
        if GetFileInformationByHandle(h, &mut info) == FALSE
            || (info.dw_file_attributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0
        {
            return Ok(false);
        }
        let mut owner_sid: *mut c_void = ptr::null_mut();
        let mut sd: *mut c_void = ptr::null_mut();
        let sec_rc = GetSecurityInfo(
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
        if sec_rc != 0 {
            return Ok(false);
        }
        let Some(owner_str) = sid_ptr_to_string(owner_sid) else {
            return Ok(false);
        };
        Ok(is_owner_sid_eligible_for_low_il(
            &owner_str,
            expected_owner_sid,
        ))
    }
}

///
/// Returns `Ok(true)` if raised from Low -> Medium, `Ok(false)` if no-op (not Low IL), or `Err`
/// if rejected/failed. Never downgrades Medium/High/System IL targets.
pub(super) fn restore_low_integrity_to_medium_atomic(
    path: &Path,
    expected_owner_sid: Option<&str>,
) -> Result<bool, BackendError> {
    let path_str = path.to_string_lossy();
    if is_protected_system_path_for_il_restore(&path_str) {
        return Err(BackendError::validation(format!(
            "Refusing integrity-level restore on protected system path '{}'",
            path.display()
        )));
    }
    reject_symlinks_and_reparse_points(path).map_err(BackendError::validation)?;

    let wide = to_wide_null(&path_str);
    unsafe {
        let h = CreateFileW(
            wide.as_ptr(),
            READ_CONTROL | WRITE_OWNER,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            ptr::null(),
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
            ptr::null_mut(),
        );
        if h == INVALID_HANDLE_VALUE || h.is_null() {
            return Err(BackendError::runtime(format!(
                "Failed to open '{}' for atomic IL verification/restore (error {})",
                path.display(),
                GetLastError()
            )));
        }
        let _handle_guard = OwnedHandle(h);

        let mut info: ByHandleFileInformation = std::mem::zeroed();
        if GetFileInformationByHandle(h, &mut info) == FALSE {
            return Err(BackendError::runtime(format!(
                "GetFileInformationByHandle failed for '{}' (error {})",
                path.display(),
                GetLastError()
            )));
        }
        if (info.dw_file_attributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            return Err(BackendError::validation(format!(
                "Refusing integrity-level restore on '{}': target is an NTFS reparse point",
                path.display()
            )));
        }
        let is_dir = (info.dw_file_attributes & FILE_ATTRIBUTE_DIRECTORY) != 0;

        let mut owner_sid: *mut c_void = ptr::null_mut();
        let mut sacl: *mut c_void = ptr::null_mut();
        let mut sd: *mut c_void = ptr::null_mut();
        let sec_rc = GetSecurityInfo(
            h,
            SE_FILE_OBJECT,
            OWNER_SECURITY_INFORMATION | LABEL_SECURITY_INFORMATION,
            &mut owner_sid,
            ptr::null_mut(),
            ptr::null_mut(),
            &mut sacl,
            &mut sd,
        );
        let _sd_guard = OwnedLocalAlloc(sd);
        if sec_rc != 0 {
            return Err(BackendError::runtime(format!(
                "GetSecurityInfo(OWNER|LABEL) failed for '{}' (error {sec_rc})",
                path.display()
            )));
        }

        let owner_str = sid_ptr_to_string(owner_sid).ok_or_else(|| {
            BackendError::runtime(format!(
                "Failed to read owner SID for '{}'; refusing IL restore",
                path.display()
            ))
        })?;
        if !is_owner_sid_eligible_for_low_il(&owner_str, expected_owner_sid) {
            return Err(BackendError::validation(format!(
                "Refusing integrity-level restore on '{}': owner '{owner_str}' is ineligible or does not match expected user SID '{:?}'",
                path.display(),
                expected_owner_sid
            )));
        }

        // Inspect live SACL mandatory label ACE (ignoring INHERIT_ONLY_ACE).
        let mut current_il_rid: Option<u32> = None;
        if !sacl.is_null() {
            let mut size_info = AclSizeInformation {
                ace_count: 0,
                acl_bytes_in_use: 0,
                acl_bytes_free: 0,
            };
            if GetAclInformation(
                sacl,
                &mut size_info as *mut AclSizeInformation as *mut c_void,
                std::mem::size_of::<AclSizeInformation>() as Dword,
                ACL_SIZE_INFORMATION_CLASS,
            ) != FALSE
            {
                for idx in 0..size_info.ace_count {
                    let mut ace_ptr: *mut c_void = ptr::null_mut();
                    if GetAce(sacl, idx, &mut ace_ptr) == FALSE || ace_ptr.is_null() {
                        continue;
                    }
                    let hdr = &*(ace_ptr as *const AceHeader);
                    if hdr.ace_type != SYSTEM_MANDATORY_LABEL_ACE_TYPE
                        || (hdr.ace_size as usize) < 12
                        || (hdr.ace_flags & INHERIT_ONLY_ACE) != 0
                    {
                        continue;
                    }
                    // SYSTEM_MANDATORY_LABEL_ACE shares the exact Header+Mask+SidStart layout.
                    let label_ace = ace_ptr as *const AccessDeniedAce;
                    let sid_ptr = ptr::addr_of!((*label_ace).sid_start) as *const c_void;
                    if let Some(label_sid_str) = sid_ptr_to_string(sid_ptr) {
                        if let Some(rid) = parse_mandatory_label_sid_rid(&label_sid_str) {
                            current_il_rid = Some(rid);
                            break;
                        }
                    }
                }
            }
        }

        // H1: NEVER downgrade Medium/High/System/ProtectedProcess IL to Medium.
        // Only raise targets whose live integrity label is explicitly Low (0x1000).
        if !is_integrity_level_eligible_for_medium_restore(current_il_rid) {
            return Ok(false);
        }

        let medium_sid = well_known_sid_to_owned_sid("S-1-16-8192")?;
        let acl_bytes = ((16usize + medium_sid.byte_len as usize + 7) & !7) as Dword;
        let mut new_sacl = vec![0u64; (acl_bytes as usize) / 8];
        if InitializeAcl(new_sacl.as_mut_ptr() as *mut c_void, acl_bytes, ACL_REVISION) == FALSE {
            return Err(BackendError::runtime(format!(
                "InitializeAcl(SACL) failed for '{}' (error {})",
                path.display(),
                GetLastError()
            )));
        }
        let ace_flags: Dword = if is_dir {
            (OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE) as Dword
        } else {
            0
        };
        if AddMandatoryAce(
            new_sacl.as_mut_ptr() as *mut c_void,
            ACL_REVISION,
            ace_flags,
            SYSTEM_MANDATORY_LABEL_NO_WRITE_UP,
            medium_sid.as_ptr(),
        ) == FALSE
        {
            return Err(BackendError::runtime(format!(
                "AddMandatoryAce(Medium) failed for '{}' (error {})",
                path.display(),
                GetLastError()
            )));
        }

        let set_rc = SetSecurityInfo(
            h,
            SE_FILE_OBJECT,
            LABEL_SECURITY_INFORMATION,
            ptr::null_mut(),
            ptr::null_mut(),
            ptr::null_mut(),
            new_sacl.as_mut_ptr() as *mut c_void,
        );
        if set_rc != 0 {
            return Err(BackendError::runtime(format!(
                "SetSecurityInfo(LABEL_SECURITY_INFORMATION) failed for '{}' (error {set_rc})",
                path.display()
            )));
        }
        Ok(true)
    }
}

/// S3: Atomically replaces all explicit `ACCESS_DENIED_ACE` entries for `sandbox_sid`
/// on `path` with `replacement_masks` in a single `SetSecurityInfo` kernel operation on
/// a non-reparse handle — eliminating any zero-deny race window during paired-deny removal
/// or schema migration.
fn replace_sandbox_deny_aces_atomic(
    path: &Path,
    sandbox_sid: &OwnedSid,
    replacement_masks: &[Dword],
) -> Result<(), BackendError> {
    let wide = to_wide_null(&path.to_string_lossy());
    unsafe {
        let h = CreateFileW(
            wide.as_ptr(),
            READ_CONTROL | WRITE_DAC,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            ptr::null(),
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
            ptr::null_mut(),
        );
        if h == INVALID_HANDLE_VALUE || h.is_null() {
            return Err(BackendError::runtime(format!(
                "Failed to open '{}' with WRITE_DAC for atomic DACL update (error {})",
                path.display(),
                GetLastError()
            )));
        }
        let _handle_guard = OwnedHandle(h);
        let mut info: ByHandleFileInformation = std::mem::zeroed();
        if GetFileInformationByHandle(h, &mut info) == FALSE {
            return Err(BackendError::runtime(format!(
                "GetFileInformationByHandle failed for '{}' (error {})",
                path.display(),
                GetLastError()
            )));
        }
        if (info.dw_file_attributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            return Err(BackendError::validation(format!(
                "Refusing atomic DACL update on '{}': target is an NTFS reparse point / junction",
                path.display()
            )));
        }
        let is_dir = (info.dw_file_attributes & FILE_ATTRIBUTE_DIRECTORY) != 0;

        let mut old_dacl: *mut c_void = ptr::null_mut();
        let mut sd: *mut c_void = ptr::null_mut();
        let sec_rc = GetSecurityInfo(
            h,
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            ptr::null_mut(),
            ptr::null_mut(),
            &mut old_dacl,
            ptr::null_mut(),
            &mut sd,
        );
        let _sd_guard = OwnedLocalAlloc(sd);
        if sec_rc != 0 {
            return Err(BackendError::runtime(format!(
                "GetSecurityInfo failed for '{}' with error {sec_rc}",
                path.display()
            )));
        }

        let mut control: u16 = 0;
        let mut rev: Dword = 0;
        let dacl_protected = !sd.is_null()
            && GetSecurityDescriptorControl(sd, &mut control, &mut rev) != FALSE
            && (control & SE_DACL_PROTECTED) != 0;

        let mut other_denies: Vec<Vec<u8>> = Vec::new();
        let mut other_aces: Vec<Vec<u8>> = Vec::new();

        if !old_dacl.is_null() {
            let mut size_info = AclSizeInformation {
                ace_count: 0,
                acl_bytes_in_use: 0,
                acl_bytes_free: 0,
            };
            if GetAclInformation(
                old_dacl,
                &mut size_info as *mut AclSizeInformation as *mut c_void,
                std::mem::size_of::<AclSizeInformation>() as Dword,
                ACL_SIZE_INFORMATION_CLASS,
            ) == FALSE
            {
                return Err(BackendError::runtime(format!(
                    "GetAclInformation failed for '{}' with error {}",
                    path.display(),
                    GetLastError()
                )));
            }

            for idx in 0..size_info.ace_count {
                let mut ace_ptr: *mut c_void = ptr::null_mut();
                if GetAce(old_dacl, idx, &mut ace_ptr) == FALSE || ace_ptr.is_null() {
                    continue;
                }
                let hdr = &*(ace_ptr as *const AceHeader);
                let ace_len = hdr.ace_size as usize;
                if ace_len < std::mem::size_of::<AceHeader>() {
                    continue;
                }
                let is_inherited = (hdr.ace_flags & INHERITED_ACE) != 0;
                if !dacl_protected && is_inherited {
                    continue;
                }
                if hdr.ace_type == ACCESS_DENIED_ACE_TYPE && ace_len >= 12 {
                    let deny_ace = ace_ptr as *const AccessDeniedAce;
                    let sid_ptr = ptr::addr_of!((*deny_ace).sid_start) as *const c_void;
                    if EqualSid(sid_ptr, sandbox_sid.as_ptr()) != FALSE {
                        continue;
                    }
                }
                let raw_bytes = std::slice::from_raw_parts(ace_ptr as *const u8, ace_len).to_vec();
                if hdr.ace_type == ACCESS_DENIED_ACE_TYPE && !is_inherited {
                    other_denies.push(raw_bytes);
                } else {
                    other_aces.push(raw_bytes);
                }
            }
        }

        let per_new_ace = (8usize + sandbox_sid.byte_len as usize + 3) & !3;
        let existing_bytes: usize = other_denies
            .iter()
            .chain(other_aces.iter())
            .map(Vec::len)
            .sum();
        let raw_acl_size = 8usize + replacement_masks.len() * per_new_ace + existing_bytes + 32;
        let acl_size = (raw_acl_size + 7) & !7;
        if acl_size > u16::MAX as usize {
            return Err(BackendError::runtime(format!(
                "Rebuilt ACL size ({acl_size} bytes) exceeds Windows ACL limit for '{}'",
                path.display()
            )));
        }

        let mut new_acl_buf = vec![0u64; acl_size / 8];
        let new_acl_ptr = new_acl_buf.as_mut_ptr() as *mut c_void;
        if InitializeAcl(new_acl_ptr, acl_size as Dword, ACL_REVISION) == FALSE {
            return Err(BackendError::runtime(format!(
                "InitializeAcl failed for '{}' with error {}",
                path.display(),
                GetLastError()
            )));
        }

        let inherit_flags: Dword = if is_dir {
            (OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE) as Dword
        } else {
            0
        };
        for &mask in replacement_masks {
            if AddAccessDeniedAceEx(
                new_acl_ptr,
                ACL_REVISION,
                inherit_flags,
                mask,
                sandbox_sid.as_ptr(),
            ) == FALSE
            {
                return Err(BackendError::runtime(format!(
                    "AddAccessDeniedAceEx failed for '{}' with error {}",
                    path.display(),
                    GetLastError()
                )));
            }
        }
        for ace in other_denies.iter().chain(other_aces.iter()) {
            if AddAce(
                new_acl_ptr,
                ACL_REVISION,
                MAXDWORD,
                ace.as_ptr() as *const c_void,
                ace.len() as Dword,
            ) == FALSE
            {
                return Err(BackendError::runtime(format!(
                    "AddAce failed for '{}' with error {}",
                    path.display(),
                    GetLastError()
                )));
            }
        }

        let sec_info = if dacl_protected {
            DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION
        } else {
            DACL_SECURITY_INFORMATION
        };
        let set_rc = SetSecurityInfo(
            h,
            SE_FILE_OBJECT,
            sec_info,
            ptr::null_mut(),
            ptr::null_mut(),
            new_acl_ptr,
            ptr::null_mut(),
        );
        if set_rc != 0 {
            return Err(BackendError::runtime(format!(
                "SetSecurityInfo atomic DACL replacement failed for '{}' with error {set_rc}",
                path.display()
            )));
        }
        Ok(())
    }
}

pub(super) fn load_tracked_denies(file: &Path) -> TrackedDeniesFile {
    if reject_symlinks_and_reparse_points(file).is_err() {
        return TrackedDeniesFile {
            schema_version: DENIES_SCHEMA_VERSION,
            entries: BTreeMap::new(),
            identities: BTreeMap::new(),
        };
    }
    let Ok(raw) = std::fs::read_to_string(file) else {
        return TrackedDeniesFile {
            schema_version: DENIES_SCHEMA_VERSION,
            entries: BTreeMap::new(),
            identities: BTreeMap::new(),
        };
    };
    parse_tracked_denies_file(&raw)
}

pub(super) fn load_tracked_denies_with_legacy_fallback() -> (std::path::PathBuf, TrackedDeniesFile) {
    let primary = denies_state_file();
    if primary.exists() {
        return (primary.clone(), load_tracked_denies(&primary));
    }
    let legacy = legacy_denies_state_file();
    if legacy.exists() {
        return (primary, load_tracked_denies(&legacy));
    }
    (
        primary,
        TrackedDeniesFile {
            schema_version: DENIES_SCHEMA_VERSION,
            entries: BTreeMap::new(),
            identities: BTreeMap::new(),
        },
    )
}

pub(super) fn save_tracked_denies(
    file: &Path,
    schema_version: u64,
    items: &BTreeMap<String, String>,
    identities: &BTreeMap<String, String>,
    real_user_sid: Option<&str>,
) {
    if let Some(parent) = file.parent() {
        if !parent.exists() {
            if is_process_elevated() {
                if let Some(root) = parent.parent() {
                    if harden_state_dir_acl(root, real_user_sid).is_err() {
                        return;
                    }
                }
            } else if std::fs::create_dir_all(parent).is_err() {
                return;
            }
        }
    }
    let _ = write_state_file_safely(
        file,
        &serialize_tracked_denies_file(schema_version, items, identities),
    );
}

pub fn cmd_denies(req: &DeniesRequest) -> Result<DeniesResponse, BackendError> {
    validate_denies_request(req)?;
    // P0-2: Resolve sandbox account SID (NEVER fall back to current_user_sid!) and refuse self-SID
    let sid = match req.sid.as_deref() {
        Some(s) => s.to_string(),
        None => {
            let sandbox_user = configured_sandbox_username()?;
            resolve_sandbox_user_sid(&sandbox_user)?
        }
    };
    let current_sid = current_user_sid();
    ensure_not_current_user_sid(&sid, current_sid.as_deref())?;
    let sandbox_sid_owned = string_sid_to_owned_sid(&sid)?;

    // R3-P0-3: Validate allow_write paths reject symlinks/junctions/reparse points and \\?\UNC\
    let mut canon_allow_writes: Vec<String> = Vec::with_capacity(req.allow_write.len());
    for raw_allow in &req.allow_write {
        let sanitized = sanitize_path(raw_allow).map_err(BackendError::validation)?;
        reject_symlinks_and_reparse_points(Path::new(&sanitized))
            .map_err(BackendError::validation)?;
        let canon = canonicalize_path_best_effort(&sanitized).map_err(BackendError::validation)?;
        reject_symlinks_and_reparse_points(&canon).map_err(BackendError::validation)?;
        canon_allow_writes.push(canon.to_string_lossy().into_owned());
    }

    let icacls = icacls_exe_path()?;
    let started = Instant::now();
    let deadline = req.deadline_ms.map(Duration::from_millis);
    let (state_file, loaded) = load_tracked_denies_with_legacy_fallback();
    let loaded_schema_version = loaded.schema_version;
    let previous = loaded.entries;
    let previous_identities = loaded.identities;
    let mut next_tracked: BTreeMap<String, String> = BTreeMap::new();
    let mut next_identities: BTreeMap<String, String> = BTreeMap::new();

    let mut in_place = 0u64;
    let mut planted = 0u64;
    let mut laid = 0u64;
    let mut guarded = 0u64;
    let mut extras_skipped = 0u64;
    let mut stands = 0u64;
    let mut handed_back = 0u64;
    let mut deadline_expired = false;
    let mut unguarded_errors: Vec<String> = Vec::new();

    let sid_arg = format!("*{sid}");

    for raw_path in &req.deny_read {
        let sanitized = sanitize_path(raw_path).map_err(BackendError::validation)?;
        reject_symlinks_and_reparse_points(Path::new(&sanitized))
            .map_err(BackendError::validation)?;
        let path = canonicalize_path_best_effort(&sanitized).map_err(BackendError::validation)?;
        reject_symlinks_and_reparse_points(&path).map_err(BackendError::validation)?;
        let path_str = path.to_string_lossy().into_owned();
        let key = normalize_tracked_acl_key('R', &path_str);
        if deadline.is_some_and(|d| started.elapsed() >= d) {
            deadline_expired = true;
            extras_skipped += 1;
            if path.exists() {
                let inspected = inspect_file_identity_and_deny_aces(&path, &sandbox_sid_owned).ok();
                let needs_reapply = should_reapply_tracked_deny(
                    loaded_schema_version,
                    &key,
                    &previous,
                    &previous_identities,
                    inspected.as_ref().map(|i| i.identity.as_str()),
                    inspected.as_ref().is_some_and(|i| i.has_deny_read),
                );
                if needs_reapply {
                    unguarded_errors.push(format!(
                        "Deadline expired before guarding existing denyRead target '{path_str}'"
                    ));
                }
            } else if let Some(root) =
                find_matching_allow_write_root(&path_str, &canon_allow_writes)
            {
                unguarded_errors.push(format!(
                    "Deadline expired before guarding denyRead target '{path_str}' inside allowWrite root '{root}'"
                ));
            }
            continue;
        }
        if !path.exists() {
            // R3-P0-2: Do NOT silently skip non-existent deny_read targets inside allow_write.
            if let Some(root) = find_matching_allow_write_root(&path_str, &canon_allow_writes) {
                unguarded_errors.push(format!(
                    "Cannot guard non-existent denyRead target '{path_str}' inside allowWrite root '{root}'"
                ));
            }
            extras_skipped += 1;
            continue;
        }
        let inspected = inspect_file_identity_and_deny_aces(&path, &sandbox_sid_owned)?;
        if !should_reapply_tracked_deny(
            loaded_schema_version,
            &key,
            &previous,
            &previous_identities,
            Some(inspected.identity.as_str()),
            inspected.has_deny_read,
        ) {
            in_place += 1;
            stands += 1;
            next_tracked.insert(key.clone(), path_str);
            next_identities.insert(key, inspected.identity);
            continue;
        }
        let perm_arg = icacls_perm_arg(&sid_arg, "R", inspected.is_dir);
        let ok = Command::new(&icacls)
            .arg(&path)
            .arg("/deny")
            .arg(&perm_arg)
            .arg("/L")
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        if ok {
            planted += 1;
            guarded += 1;
            let refreshed_id = inspect_file_identity_and_deny_aces(&path, &sandbox_sid_owned)
                .map(|i| i.identity)
                .unwrap_or(inspected.identity);
            next_tracked.insert(key.clone(), path_str);
            next_identities.insert(key, refreshed_id);
        } else {
            extras_skipped += 1;
            unguarded_errors.push(format!(
                "icacls /deny failed for existing denyRead target '{path_str}'"
            ));
        }
    }

    for raw_path in &req.deny_write {
        let sanitized = sanitize_path(raw_path).map_err(BackendError::validation)?;
        reject_symlinks_and_reparse_points(Path::new(&sanitized))
            .map_err(BackendError::validation)?;
        let path = canonicalize_path_best_effort(&sanitized).map_err(BackendError::validation)?;
        reject_symlinks_and_reparse_points(&path).map_err(BackendError::validation)?;
        let path_str = path.to_string_lossy().into_owned();
        let key = normalize_tracked_acl_key('W', &path_str);
        if deadline.is_some_and(|d| started.elapsed() >= d) {
            deadline_expired = true;
            extras_skipped += 1;
            if path.exists() {
                let inspected = inspect_file_identity_and_deny_aces(&path, &sandbox_sid_owned).ok();
                let needs_reapply = should_reapply_tracked_deny(
                    loaded_schema_version,
                    &key,
                    &previous,
                    &previous_identities,
                    inspected.as_ref().map(|i| i.identity.as_str()),
                    inspected.as_ref().is_some_and(|i| i.has_deny_write),
                );
                if needs_reapply {
                    unguarded_errors.push(format!(
                        "Deadline expired before guarding existing denyWrite target '{path_str}'"
                    ));
                }
            } else if let Some(root) =
                find_matching_allow_write_root(&path_str, &canon_allow_writes)
            {
                unguarded_errors.push(format!(
                    "Deadline expired before guarding denyWrite target '{path_str}' inside allowWrite root '{root}'"
                ));
            }
            continue;
        }
        if !path.exists() {
            // R3-P0-2: Do NOT silently skip non-existent deny_write targets inside allow_write.
            if let Some(root) = find_matching_allow_write_root(&path_str, &canon_allow_writes) {
                unguarded_errors.push(format!(
                    "Cannot guard non-existent denyWrite target '{path_str}' inside allowWrite root '{root}'"
                ));
            }
            extras_skipped += 1;
            continue;
        }
        let inspected = inspect_file_identity_and_deny_aces(&path, &sandbox_sid_owned)?;
        if !should_reapply_tracked_deny(
            loaded_schema_version,
            &key,
            &previous,
            &previous_identities,
            Some(inspected.identity.as_str()),
            inspected.has_deny_write,
        ) {
            in_place += 1;
            stands += 1;
            next_tracked.insert(key.clone(), path_str);
            next_identities.insert(key, inspected.identity);
            continue;
        }
        let is_dir = inspected.is_dir;
        // S3 & P1-E1(b): When upgrading from legacy schema (< DENIES_SCHEMA_VERSION), atomically
        // replace old `(W)` SYNCHRONIZE deny ACEs via SetSecurityInfo without any zero-deny gap.
        let ok = if loaded_schema_version < DENIES_SCHEMA_VERSION && previous.contains_key(&key) {
            let paired_r_key = normalize_tracked_acl_key('R', &path_str);
            let masks: Vec<Dword> = if next_tracked.contains_key(&paired_r_key) {
                vec![DENY_READ_ACCESS_MASK, DENY_WRITE_ACCESS_MASK]
            } else {
                vec![DENY_WRITE_ACCESS_MASK]
            };
            replace_sandbox_deny_aces_atomic(&path, &sandbox_sid_owned, &masks).is_ok()
        } else {
            let perm_arg = icacls_perm_arg(&sid_arg, DENY_WRITE_PERM, is_dir);
            Command::new(&icacls)
                .arg(&path)
                .arg("/deny")
                .arg(&perm_arg)
                .arg("/L")
                .status()
                .map(|s| s.success())
                .unwrap_or(false)
        };
        if ok {
            planted += 1;
            guarded += 1;
            let refreshed_id = inspect_file_identity_and_deny_aces(&path, &sandbox_sid_owned)
                .map(|i| i.identity)
                .unwrap_or(inspected.identity);
            next_tracked.insert(key.clone(), path_str);
            next_identities.insert(key, refreshed_id);
        } else {
            extras_skipped += 1;
            unguarded_errors.push(format!(
                "icacls /deny failed for existing denyWrite target '{path_str}'"
            ));
        }
    }

    // E5-P1-3 & P1-E2(c): Fail closed before granting allow_write if ANY deny target failed to
    // be guarded (non-existent inside allow_write, icacls /deny failure on existing target, or
    // deadline expiry before guarding any existing deny target).
    if !unguarded_errors.is_empty() {
        for (k, v) in &previous {
            next_tracked.entry(k.clone()).or_insert_with(|| v.clone());
        }
        for (k, v) in &previous_identities {
            next_identities
                .entry(k.clone())
                .or_insert_with(|| v.clone());
        }
        save_tracked_denies(
            &state_file,
            loaded_schema_version.min(DENIES_SCHEMA_VERSION),
            &next_tracked,
            &next_identities,
            current_sid.as_deref(),
        );
        return Err(BackendError::runtime(format!(
            "Unguarded deny target(s) before allowWrite grant: {}",
            unguarded_errors.join("; ")
        )));
    }

    for path_str in &canon_allow_writes {
        if deadline.is_some_and(|d| started.elapsed() >= d) {
            deadline_expired = true;
            extras_skipped += 1;
            continue;
        }
        let path = Path::new(path_str);
        if !path.exists() {
            extras_skipped += 1;
            continue;
        }
        // R1-H2: Check owner eligibility BEFORE granting Modify / lowering IL so Admin-owned
        // or cross-user workspaces (which cannot be restored later) are never lowered to Low IL
        // and never leave wedged stale `A:` entries in denies.json.
        if !matches!(
            is_path_eligible_for_low_il(path, current_sid.as_deref()),
            Ok(true)
        ) {
            extras_skipped += 1;
            continue;
        }
        let key = normalize_tracked_acl_key('A', path_str);
        let is_dir = path.is_dir();
        let perm_arg = icacls_perm_arg(&sid_arg, "M", is_dir);
        let grant_ok = Command::new(&icacls)
            .arg(path)
            .arg("/grant")
            .arg(&perm_arg)
            .arg("/L")
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        if grant_ok {
            // P1-E1(a): Apply Low integrity label to allow_write roots so Low-IL restricted
            // tokens can write without MIC NO_WRITE_UP denial.
            let il_arg = icacls_integrity_label_arg("Low", is_dir);
            let il_ok = Command::new(&icacls)
                .arg(path)
                .arg("/setintegritylevel")
                .arg(&il_arg)
                .arg("/L")
                .status()
                .map(|s| s.success())
                .unwrap_or(false);
            if il_ok {
                laid += 1;
                next_tracked.insert(key, path_str.clone());
            } else {
                // Roll back the /grant if lowering the integrity label failed.
                let _ = Command::new(&icacls)
                    .arg(path)
                    .arg("/remove:g")
                    .arg(&sid_arg)
                    .arg("/L")
                    .status();
                extras_skipped += 1;
            }
        } else {
            extras_skipped += 1;
        }
    }

    // R3-P0-3: If deadline expired mid-loop, preserve ALL remaining previous keys and SKIP
    // the stale-entry removal loop so existing .ssh/.aws deny ACEs are NEVER stripped on timeout!
    if deadline_expired {
        for (old_key, old_path) in &previous {
            next_tracked
                .entry(old_key.clone())
                .or_insert_with(|| old_path.clone());
        }
        for (old_key, old_id) in &previous_identities {
            next_identities
                .entry(old_key.clone())
                .or_insert_with(|| old_id.clone());
        }
    } else {
        for (old_key, raw_old_path) in &previous {
            if !next_tracked.contains_key(old_key) {
                let Some((prefix, _)) = old_key.split_once(':') else {
                    continue;
                };
                // P0-6: Sanitize every old_path loaded from denies.json before invoking icacls.exe
                let Ok(old_path) = sanitize_path(raw_old_path) else {
                    continue;
                };
                // P1-E2(a): Never invoke ACL mutation on a symlink/reparse point.
                let old_path_ref = Path::new(&old_path);
                if reject_symlinks_and_reparse_points(old_path_ref).is_err() {
                    continue;
                }
                if !old_path_ref.exists() {
                    handed_back += 1;
                    continue;
                }
                if prefix == "A" {
                    // R3-P1-5 & P1-E1(a) & H1 & M5: Revoke stale allow_write grant and atomically
                    // restore Low->Medium IL, checking BOTH statuses and retaining `old_key` in
                    // denies.json if cleanup fails so Modify + Low IL grants never leak permanently.
                    let rm_ok = Command::new(&icacls)
                        .arg(&old_path)
                        .arg("/remove:g")
                        .arg(&sid_arg)
                        .arg("/L")
                        .status()
                        .map(|s| s.success())
                        .unwrap_or(false);
                    let il_ok = if old_path_ref.exists() {
                        match restore_low_integrity_to_medium_atomic(
                            old_path_ref,
                            current_sid.as_deref(),
                        ) {
                            Ok(_) => true,
                            Err(err) => {
                                unguarded_errors.push(format!(
                                    "Failed to restore Medium IL for stale allow_write '{old_path}': {}",
                                    err.message
                                ));
                                false
                            }
                        }
                    } else {
                        true
                    };
                    if !rm_ok {
                        unguarded_errors.push(format!(
                            "icacls /remove:g failed for stale allow_write '{old_path}'"
                        ));
                    }
                    if rm_ok && il_ok {
                        handed_back += 1;
                    } else {
                        next_tracked.insert(old_key.clone(), raw_old_path.clone());
                        if let Some(old_id) = previous_identities.get(old_key) {
                            next_identities.insert(old_key.clone(), old_id.clone());
                        }
                    }
                    continue;
                }
                // S3 & P1-11 & P1-E2(b): When a paired deny mode (R vs W) is still active,
                // atomically swap the DACL via `SetSecurityInfo` with the remaining deny mask
                // in ONE kernel operation — ZERO gap where both denies are absent!
                let paired_remaining = if prefix == "W" {
                    let r_key = normalize_tracked_acl_key('R', &old_path);
                    if next_tracked.contains_key(&r_key) {
                        Some((r_key, DENY_READ_ACCESS_MASK, "R"))
                    } else {
                        None
                    }
                } else if prefix == "R" {
                    let w_key = normalize_tracked_acl_key('W', &old_path);
                    if next_tracked.contains_key(&w_key) {
                        Some((w_key, DENY_WRITE_ACCESS_MASK, DENY_WRITE_PERM))
                    } else {
                        None
                    }
                } else {
                    None
                };

                if let Some((paired_key, remaining_mask, perm_label)) = paired_remaining {
                    if replace_sandbox_deny_aces_atomic(
                        old_path_ref,
                        &sandbox_sid_owned,
                        &[remaining_mask],
                    )
                    .is_err()
                    {
                        next_tracked.remove(&paired_key);
                        next_identities.remove(&paired_key);
                        unguarded_errors.push(format!(
                            "Failed to atomically replace paired deny ACE ({perm_label}) for '{old_path}' while removing stale '{old_key}'"
                        ));
                    }
                } else {
                    let removed_ok =
                        replace_sandbox_deny_aces_atomic(old_path_ref, &sandbox_sid_owned, &[])
                            .is_ok()
                            || Command::new(&icacls)
                                .arg(&old_path)
                                .arg("/remove:d")
                                .arg(&sid_arg)
                                .arg("/L")
                                .status()
                                .map(|s| s.success())
                                .unwrap_or(false);
                    if !removed_ok {
                        next_tracked.insert(old_key.clone(), raw_old_path.clone());
                        if let Some(old_id) = previous_identities.get(old_key) {
                            next_identities.insert(old_key.clone(), old_id.clone());
                        }
                        unguarded_errors.push(format!(
                            "Failed to remove stale deny ACE '{old_key}' for '{old_path}'"
                        ));
                        continue;
                    }
                }
                handed_back += 1;
            }
        }
    }

    let persisted_version = if deadline_expired || !unguarded_errors.is_empty() {
        loaded_schema_version.min(DENIES_SCHEMA_VERSION)
    } else {
        DENIES_SCHEMA_VERSION
    };
    save_tracked_denies(
        &state_file,
        persisted_version,
        &next_tracked,
        &next_identities,
        current_sid.as_deref(),
    );

    if !unguarded_errors.is_empty() {
        return Err(BackendError::runtime(format!(
            "Unguarded deny target(s) after stale ACL cleanup: {}",
            unguarded_errors.join("; ")
        )));
    }

    Ok(DeniesResponse {
        in_place,
        planted,
        laid,
        pushed_down: 0,
        guarded,
        extras_skipped,
        ms: started.elapsed().as_millis() as u64,
        stands,
        handed_back,
    })
}

fn load_win_acl_holders() -> AclHoldersTable {
    let file = acl_holders_state_file();
    if reject_symlinks_and_reparse_points(&file).is_err() {
        return AclHoldersTable::default();
    }
    std::fs::read_to_string(&file)
        .map(|raw| AclHoldersTable::from_json(&raw))
        .unwrap_or_default()
}

fn save_win_acl_holders(table: &AclHoldersTable, real_user_sid: Option<&str>) -> Result<(), BackendError> {
    let file = acl_holders_state_file();
    if let Some(parent) = file.parent() {
        if !parent.exists() {
            if is_process_elevated() {
                if let Some(root) = parent.parent() {
                    harden_state_dir_acl(root, real_user_sid)?;
                }
            } else {
                std::fs::create_dir_all(parent).map_err(|e| {
                    BackendError::runtime(format!(
                        "Failed to create ACL holders directory '{}': {e}",
                        parent.display()
                    ))
                })?;
            }
        }
    }
    write_state_file_safely(&file, &table.to_json())
}

pub fn cmd_acl_grant(
    opts: &AclHolderOptions,
    req: &AclGrantRequest,
) -> Result<(), BackendError> {
    let current_sid = current_user_sid();
    validate_acl_holder_options(opts, current_sid.as_deref())?;
    let _sandbox_sid_owned = string_sid_to_owned_sid(&opts.sandbox_user_sid)?;
    let icacls = icacls_exe_path()?;
    let sid_arg = format!("*{}", opts.sandbox_user_sid);
    let mut table = load_win_acl_holders();

    for raw in &req.read {
        let sanitized = sanitize_path(raw).map_err(BackendError::validation)?;
        reject_symlinks_and_reparse_points(Path::new(&sanitized))
            .map_err(BackendError::validation)?;
        let canon = canonicalize_path_best_effort(&sanitized).map_err(BackendError::validation)?;
        reject_symlinks_and_reparse_points(&canon).map_err(BackendError::validation)?;
        if !canon.exists() {
            continue;
        }
        let canon_str = canon.to_string_lossy().into_owned();
        let is_dir = canon.is_dir();
        let perm_arg = icacls_perm_arg(&sid_arg, "RX", is_dir);
        let ok = Command::new(&icacls)
            .arg(&canon)
            .arg("/grant")
            .arg(&perm_arg)
            .arg("/L")
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        if !ok {
            return Err(BackendError::runtime(format!(
                "icacls /grant RX failed for '{canon_str}'"
            )));
        }
        let key = normalize_windows_path_key(&canon_str);
        table.record_entry(
            &opts.sandbox_user_sid,
            opts.holder_pid,
            "GR",
            &key,
            &canon_str,
            false,
        );
    }

    for raw in &req.write {
        let sanitized = sanitize_path(raw).map_err(BackendError::validation)?;
        reject_symlinks_and_reparse_points(Path::new(&sanitized))
            .map_err(BackendError::validation)?;
        let canon = canonicalize_path_best_effort(&sanitized).map_err(BackendError::validation)?;
        reject_symlinks_and_reparse_points(&canon).map_err(BackendError::validation)?;
        if !canon.exists() {
            continue;
        }
        let canon_str = canon.to_string_lossy().into_owned();
        if is_protected_system_path_for_il_restore(&canon_str) {
            return Err(BackendError::validation(format!(
                "Refusing write grant on protected system path '{canon_str}'"
            )));
        }
        let is_dir = canon.is_dir();
        let perm_arg = icacls_perm_arg(&sid_arg, "M", is_dir);
        let grant_ok = Command::new(&icacls)
            .arg(&canon)
            .arg("/grant")
            .arg(&perm_arg)
            .arg("/L")
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        if !grant_ok {
            return Err(BackendError::runtime(format!(
                "icacls /grant M failed for '{canon_str}'"
            )));
        }
        let il_arg = icacls_integrity_label_arg("Low", is_dir);
        let il_ok = Command::new(&icacls)
            .arg(&canon)
            .arg("/setintegritylevel")
            .arg(&il_arg)
            .arg("/L")
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        if !il_ok {
            let _ = Command::new(&icacls)
                .arg(&canon)
                .arg("/remove:g")
                .arg(&sid_arg)
                .arg("/L")
                .status();
            return Err(BackendError::runtime(format!(
                "icacls /setintegritylevel Low failed for '{canon_str}'"
            )));
        }
        let key = normalize_windows_path_key(&canon_str);
        table.record_entry(
            &opts.sandbox_user_sid,
            opts.holder_pid,
            "GW",
            &key,
            &canon_str,
            false,
        );
    }

    save_win_acl_holders(&table, current_sid.as_deref())
}

pub fn cmd_acl_revoke(opts: &AclHolderOptions) -> Result<Vec<AclPathOutcome>, BackendError> {
    let current_sid = current_user_sid();
    validate_acl_holder_options(opts, current_sid.as_deref())?;
    let icacls = icacls_exe_path()?;
    let sid_arg = format!("*{}", opts.sandbox_user_sid);
    let mut table = load_win_acl_holders();
    let steps = table.revoke_grants(&opts.sandbox_user_sid, opts.holder_pid);

    for step in &steps {
        let Ok(clean) = sanitize_path(&step.original_path) else {
            continue;
        };
        let path_ref = Path::new(&clean);
        if !path_ref.exists() || reject_symlinks_and_reparse_points(path_ref).is_err() {
            continue;
        }
        if !step.write_still_held && step.was_write_grant {
            let _ = restore_low_integrity_to_medium_atomic(path_ref, current_sid.as_deref());
        }
        if !step.read_still_held && !step.write_still_held {
            let _ = Command::new(&icacls)
                .arg(&clean)
                .arg("/remove:g")
                .arg(&sid_arg)
                .arg("/L")
                .status();
        } else if !step.write_still_held && step.read_still_held {
            let perm_arg = icacls_perm_arg(&sid_arg, "RX", path_ref.is_dir());
            let _ = Command::new(&icacls)
                .arg(&clean)
                .arg("/grant:r")
                .arg(&perm_arg)
                .arg("/L")
                .status();
        }
    }

    let _ = save_win_acl_holders(&table, current_sid.as_deref());
    Ok(steps.iter().map(RevokedGrantStep::to_outcome).collect())
}

fn is_missing_unc_literal(raw: &str) -> bool {
    let trimmed = raw.trim();
    let norm = trimmed.replace('/', "\\");
    if norm.starts_with(r"\\?\") || norm.starts_with(r"\\.\") || norm.starts_with(r"\??\") {
        return false;
    }
    norm.starts_with(r"\\") && !Path::new(trimmed).exists()
}

fn materialize_deny_target_if_missing(raw: &str, clean_path: &Path) -> Result<bool, BackendError> {
    if clean_path.exists() {
        return Ok(false);
    }
    reject_symlinks_and_reparse_points(clean_path).map_err(BackendError::validation)?;
    let is_dir_leaf = {
        let t = raw.trim_end();
        t.ends_with('\\') || t.ends_with('/')
    };
    if is_dir_leaf {
        std::fs::create_dir_all(clean_path).map_err(|e| {
            BackendError::runtime(format!(
                "Failed to materialize deny directory placeholder '{}': {e}",
                clean_path.display()
            ))
        })?;
    } else {
        if let Some(parent) = clean_path.parent() {
            if !parent.exists() {
                std::fs::create_dir_all(parent).map_err(|e| {
                    BackendError::runtime(format!(
                        "Failed to create parent directory '{}' for deny placeholder: {e}",
                        parent.display()
                    ))
                })?;
            }
            reject_symlinks_and_reparse_points(parent).map_err(BackendError::validation)?;
        }
        std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(clean_path)
            .map_err(|e| {
                BackendError::runtime(format!(
                    "Failed to materialize deny file placeholder '{}': {e}",
                    clean_path.display()
                ))
            })?;
    }
    reject_symlinks_and_reparse_points(clean_path).map_err(BackendError::validation)?;
    Ok(true)
}

pub fn cmd_acl_stamp(
    opts: &AclHolderOptions,
    req: &AclStampRequest,
) -> Result<(), BackendError> {
    let current_sid = current_user_sid();
    validate_acl_holder_options(opts, current_sid.as_deref())?;
    let _sandbox_sid_owned = string_sid_to_owned_sid(&opts.sandbox_user_sid)?;
    let icacls = icacls_exe_path()?;
    let sid_arg = format!("*{}", opts.sandbox_user_sid);
    let mut table = load_win_acl_holders();

    for raw in &req.deny_read {
        if is_missing_unc_literal(raw) {
            continue;
        }
        let sanitized = sanitize_path(raw).map_err(BackendError::validation)?;
        let raw_ref = Path::new(&sanitized);
        let created_ph = materialize_deny_target_if_missing(raw, raw_ref)?;
        let canon = canonicalize_path_best_effort(&sanitized).map_err(BackendError::validation)?;
        reject_symlinks_and_reparse_points(&canon).map_err(BackendError::validation)?;
        let canon_str = canon.to_string_lossy().into_owned();
        let perm_arg = icacls_perm_arg(&sid_arg, "R", canon.is_dir());
        let ok = Command::new(&icacls)
            .arg(&canon)
            .arg("/deny")
            .arg(&perm_arg)
            .arg("/L")
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        if !ok {
            return Err(BackendError::runtime(format!(
                "icacls /deny R failed for '{canon_str}'"
            )));
        }
        let key = normalize_windows_path_key(&canon_str);
        table.record_entry(
            &opts.sandbox_user_sid,
            opts.holder_pid,
            "DR",
            &key,
            &canon_str,
            created_ph,
        );
    }

    for raw in &req.deny_write {
        if is_missing_unc_literal(raw) {
            continue;
        }
        let sanitized = sanitize_path(raw).map_err(BackendError::validation)?;
        let raw_ref = Path::new(&sanitized);
        let created_ph = materialize_deny_target_if_missing(raw, raw_ref)?;
        let canon = canonicalize_path_best_effort(&sanitized).map_err(BackendError::validation)?;
        reject_symlinks_and_reparse_points(&canon).map_err(BackendError::validation)?;
        let canon_str = canon.to_string_lossy().into_owned();
        let perm_arg = icacls_perm_arg(&sid_arg, DENY_WRITE_PERM, canon.is_dir());
        let ok = Command::new(&icacls)
            .arg(&canon)
            .arg("/deny")
            .arg(&perm_arg)
            .arg("/L")
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        if !ok {
            return Err(BackendError::runtime(format!(
                "icacls /deny write failed for '{canon_str}'"
            )));
        }
        let key = normalize_windows_path_key(&canon_str);
        table.record_entry(
            &opts.sandbox_user_sid,
            opts.holder_pid,
            "DW",
            &key,
            &canon_str,
            created_ph,
        );
    }

    save_win_acl_holders(&table, current_sid.as_deref())
}

pub fn cmd_acl_restore(opts: &AclHolderOptions) -> Result<Vec<AclPathOutcome>, BackendError> {
    let current_sid = current_user_sid();
    validate_acl_holder_options(opts, current_sid.as_deref())?;
    let sandbox_sid_owned = string_sid_to_owned_sid(&opts.sandbox_user_sid)?;
    let icacls = icacls_exe_path()?;
    let sid_arg = format!("*{}", opts.sandbox_user_sid);
    let mut table = load_win_acl_holders();
    let steps = table.restore_stamps(&opts.sandbox_user_sid, opts.holder_pid);

    for step in &steps {
        let Ok(clean) = sanitize_path(&step.original_path) else {
            continue;
        };
        let path_ref = Path::new(&clean);
        if !path_ref.exists() || reject_symlinks_and_reparse_points(path_ref).is_err() {
            continue;
        }
        let mut remaining_masks = Vec::new();
        if step.deny_read_still_held {
            remaining_masks.push(DENY_READ_ACCESS_MASK);
        }
        if step.deny_write_still_held {
            remaining_masks.push(DENY_WRITE_ACCESS_MASK);
        }
        if remaining_masks.is_empty() {
            let removed = replace_sandbox_deny_aces_atomic(path_ref, &sandbox_sid_owned, &[])
                .is_ok()
                || Command::new(&icacls)
                    .arg(&clean)
                    .arg("/remove:d")
                    .arg(&sid_arg)
                    .arg("/L")
                    .status()
                    .map(|s| s.success())
                    .unwrap_or(false);
            if removed && step.created_placeholder {
                if let Ok(meta) = std::fs::symlink_metadata(path_ref) {
                    if meta.is_dir() {
                        let _ = std::fs::remove_dir(path_ref);
                    } else if meta.len() == 0 {
                        let _ = std::fs::remove_file(path_ref);
                    }
                }
            }
        } else {
            let _ =
                replace_sandbox_deny_aces_atomic(path_ref, &sandbox_sid_owned, &remaining_masks);
        }
    }

    let _ = save_win_acl_holders(&table, current_sid.as_deref());
    Ok(steps.iter().map(RestoredStampStep::to_outcome).collect())
}
