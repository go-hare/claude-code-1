use super::common::*;
use super::win_account::*;
use super::win_acl::{
    load_tracked_denies_with_legacy_fallback, restore_low_integrity_to_medium_atomic,
    save_tracked_denies,
};
use super::win_ffi::*;
use crate::protocol::{
    ProfileForgetResponse, StatusResponse, UserStatus, WfpStatus, WfpVerifyResponse,
};
use crate::security::{
    reject_symlinks_and_reparse_points, sanitize_path, validate_sandbox_username,
    DEFAULT_PROXY_PORT_END, DEFAULT_PROXY_PORT_START, DEFAULT_SANDBOX_USERNAME,
    DEFAULT_WFP_SUBLAYER_GUID,
};
use std::collections::BTreeMap;
use std::ffi::c_void;
use std::net::{SocketAddr, TcpStream, ToSocketAddrs};
use std::path::Path;
use std::process::Command;
use std::ptr;
use std::time::Duration;

struct OwnedSelfRelativeSd {
    buf: Vec<u64>,
    byte_len: Dword,
}

impl OwnedSelfRelativeSd {
    fn as_mut_ptr(&mut self) -> *mut u8 {
        self.buf.as_mut_ptr() as *mut u8
    }
}

/// Builds an 8-byte-aligned self-relative `SECURITY_DESCRIPTOR` granting `FWP_ACTRL_MATCH`
/// to `sandbox_sid` for use with `FWPM_CONDITION_ALE_USER_ID`.
fn build_wfp_user_match_sd(sandbox_sid: &OwnedSid) -> Result<OwnedSelfRelativeSd, BackendError> {
    unsafe {
        let mut abs_sd = [0u64; 8];
        if InitializeSecurityDescriptor(
            abs_sd.as_mut_ptr() as *mut c_void,
            SECURITY_DESCRIPTOR_REVISION,
        ) == FALSE
        {
            return Err(BackendError::wfp(format!(
                "InitializeSecurityDescriptor failed with error {}",
                GetLastError()
            )));
        }

        // ACL header (8) + ACCESS_ALLOWED_ACE header (8) + SID bytes, rounded up to 8-byte alignment
        let acl_bytes = ((16usize + sandbox_sid.byte_len as usize + 7) & !7) as Dword;
        let mut acl_buf = vec![0u64; (acl_bytes as usize) / 8];
        if InitializeAcl(
            acl_buf.as_mut_ptr() as *mut c_void,
            acl_bytes,
            ACL_REVISION,
        ) == FALSE
        {
            return Err(BackendError::wfp(format!(
                "InitializeAcl failed with error {}",
                GetLastError()
            )));
        }
        if AddAccessAllowedAce(
            acl_buf.as_mut_ptr() as *mut c_void,
            ACL_REVISION,
            FWP_ACTRL_MATCH,
            sandbox_sid.as_ptr(),
        ) == FALSE
        {
            return Err(BackendError::wfp(format!(
                "AddAccessAllowedAce failed with error {}",
                GetLastError()
            )));
        }
        if SetSecurityDescriptorDacl(
            abs_sd.as_mut_ptr() as *mut c_void,
            TRUE,
            acl_buf.as_mut_ptr() as *mut c_void,
            FALSE,
        ) == FALSE
        {
            return Err(BackendError::wfp(format!(
                "SetSecurityDescriptorDacl failed with error {}",
                GetLastError()
            )));
        }
        // Windows BFE / SeAccessCheck requires valid Owner and Group SIDs on WFP user-match SDs.
        if SetSecurityDescriptorOwner(
            abs_sd.as_mut_ptr() as *mut c_void,
            sandbox_sid.as_ptr(),
            FALSE,
        ) == FALSE
        {
            return Err(BackendError::wfp(format!(
                "SetSecurityDescriptorOwner failed with error {}",
                GetLastError()
            )));
        }
        if SetSecurityDescriptorGroup(
            abs_sd.as_mut_ptr() as *mut c_void,
            sandbox_sid.as_ptr(),
            FALSE,
        ) == FALSE
        {
            return Err(BackendError::wfp(format!(
                "SetSecurityDescriptorGroup failed with error {}",
                GetLastError()
            )));
        }

        let mut self_rel_len: Dword = 0;
        let _ = MakeSelfRelativeSD(
            abs_sd.as_ptr() as *const c_void,
            ptr::null_mut(),
            &mut self_rel_len,
        );
        if self_rel_len == 0 {
            return Err(BackendError::wfp(format!(
                "MakeSelfRelativeSD sizing failed with error {}",
                GetLastError()
            )));
        }
        // R3-P2-4: Allocate MakeSelfRelativeSD buffer as Vec<u64> for guaranteed 8-byte alignment.
        let u64_len = (self_rel_len as usize).div_ceil(std::mem::size_of::<u64>());
        let mut self_rel = vec![0u64; u64_len];
        if MakeSelfRelativeSD(
            abs_sd.as_ptr() as *const c_void,
            self_rel.as_mut_ptr() as *mut c_void,
            &mut self_rel_len,
        ) == FALSE
        {
            return Err(BackendError::wfp(format!(
                "MakeSelfRelativeSD failed with error {}",
                GetLastError()
            )));
        }
        Ok(OwnedSelfRelativeSd {
            buf: self_rel,
            byte_len: self_rel_len,
        })
    }
}

unsafe fn add_wfp_filter(
    engine: Handle,
    filter_key: Guid,
    sublayer_key: Guid,
    layer_key: Guid,
    name: &str,
    weight: u8,
    action_type: u32,
    conditions: &mut [FwpmFilterCondition0],
) -> Result<(), BackendError> {
    let _ = FwpmFilterDeleteByKey0(engine, &filter_key);
    let mut name_w = to_wide_null(name);
    let mut desc_w = to_wide_null("Claude Code Windows Sandbox WFP egress filter");
    let filter = FwpmFilter0 {
        filter_key,
        display_data: FwpmDisplayData0 {
            name: name_w.as_mut_ptr(),
            description: desc_w.as_mut_ptr(),
        },
        flags: FWPM_FILTER_FLAG_PERSISTENT,
        provider_key: ptr::null_mut(),
        provider_data: FwpByteBlob {
            size: 0,
            data: ptr::null_mut(),
        },
        layer_key,
        sub_layer_key: sublayer_key,
        weight: FwpValue0 {
            value_type: FWP_UINT8,
            data: FwpValueData { uint8: weight },
        },
        num_filter_conditions: conditions.len() as u32,
        filter_condition: conditions.as_mut_ptr(),
        action: FwpmAction0 {
            action_type,
            filter_type: Guid {
                data1: 0,
                data2: 0,
                data3: 0,
                data4: [0; 8],
            },
        },
        context: FwpmFilterContext { raw: [0, 0] },
        reserved: ptr::null_mut(),
        filter_id: 0,
        effective_weight: FwpValue0 {
            value_type: FWP_UINT8,
            data: FwpValueData { uint8: 0 },
        },
    };
    let mut id: u64 = 0;
    let rc = FwpmFilterAdd0(engine, &filter, ptr::null(), &mut id);
    if rc != 0 {
        return Err(BackendError::wfp(format!(
            "FwpmFilterAdd0 ('{name}') failed with code 0x{rc:08x}"
        )));
    }
    Ok(())
}

fn install_wfp_filters(
    engine: Handle,
    sublayer_guid: &Guid,
    sandbox_sid: &OwnedSid,
    proxy_port_range: [u16; 2],
    allow_loopback: bool,
    install_proxy_loopback: bool,
) -> Result<(), BackendError> {
    let mut sd_owned = build_wfp_user_match_sd(sandbox_sid)?;
    let mut sd_blob = FwpByteBlob {
        size: sd_owned.byte_len,
        data: sd_owned.as_mut_ptr(),
    };
    let user_cond = FwpmFilterCondition0 {
        field_key: FWPM_CONDITION_ALE_USER_ID,
        match_type: FWP_MATCH_EQUAL,
        condition_value: FwpValue0 {
            value_type: FWP_SECURITY_DESCRIPTOR_TYPE,
            data: FwpValueData {
                byte_blob: &mut sd_blob,
            },
        },
    };
    let mut v4_loopback = FwpV4AddrAndMask {
        addr: 0x7F00_0000, // 127.0.0.0/8
        mask: 0xFF00_0000,
    };
    let mut v6_loopback = FwpV6AddrAndMask {
        addr: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1], // ::1/128
        prefix_length: 128,
    };
    let mut port_range = FwpRange0 {
        value_low: FwpValue0 {
            value_type: FWP_UINT16,
            data: FwpValueData {
                uint16: proxy_port_range[0],
            },
        },
        value_high: FwpValue0 {
            value_type: FWP_UINT16,
            data: FwpValueData {
                uint16: proxy_port_range[1],
            },
        },
    };

    unsafe {
        // 1. Default block outbound IPv4 for sandbox user SID (weight 1)
        let mut block_v4_conds = [FwpmFilterCondition0 {
            field_key: user_cond.field_key,
            match_type: user_cond.match_type,
            condition_value: user_cond.condition_value,
        }];
        add_wfp_filter(
            engine,
            derived_filter_guid(sublayer_guid, 1),
            *sublayer_guid,
            FWPM_LAYER_ALE_AUTH_CONNECT_V4,
            "Claude Sandbox Block Outbound IPv4",
            1,
            FWP_ACTION_BLOCK,
            &mut block_v4_conds,
        )?;

        // 2. Default block outbound IPv6 for sandbox user SID (weight 1)
        let mut block_v6_conds = [FwpmFilterCondition0 {
            field_key: user_cond.field_key,
            match_type: user_cond.match_type,
            condition_value: user_cond.condition_value,
        }];
        add_wfp_filter(
            engine,
            derived_filter_guid(sublayer_guid, 2),
            *sublayer_guid,
            FWPM_LAYER_ALE_AUTH_CONNECT_V6,
            "Claude Sandbox Block Outbound IPv6",
            1,
            FWP_ACTION_BLOCK,
            &mut block_v6_conds,
        )?;

        // 3 & 4. M5: Permit loopback TCP ONLY to the configured proxy port range when
        // proxy loopback filters are enabled; omit & delete them under `--no-net` or
        // `--no-allow-loopback` without an explicit proxy port range so ephemeral
        // loopback ports [49152, 65535] are NOT unconditionally reachable.
        if install_proxy_loopback {
            let mut proxy_v4_conds = [
                FwpmFilterCondition0 {
                    field_key: user_cond.field_key,
                    match_type: user_cond.match_type,
                    condition_value: user_cond.condition_value,
                },
                FwpmFilterCondition0 {
                    field_key: FWPM_CONDITION_IP_PROTOCOL,
                    match_type: FWP_MATCH_EQUAL,
                    condition_value: FwpValue0 {
                        value_type: FWP_UINT8,
                        data: FwpValueData { uint8: IPPROTO_TCP },
                    },
                },
                FwpmFilterCondition0 {
                    field_key: FWPM_CONDITION_IP_REMOTE_ADDRESS,
                    match_type: FWP_MATCH_EQUAL,
                    condition_value: FwpValue0 {
                        value_type: FWP_V4_ADDR_MASK,
                        data: FwpValueData {
                            v4_addr_mask: &mut v4_loopback,
                        },
                    },
                },
                FwpmFilterCondition0 {
                    field_key: FWPM_CONDITION_IP_REMOTE_PORT,
                    match_type: FWP_MATCH_RANGE,
                    condition_value: FwpValue0 {
                        value_type: FWP_RANGE_TYPE,
                        data: FwpValueData {
                            range_value: &mut port_range,
                        },
                    },
                },
            ];
            add_wfp_filter(
                engine,
                derived_filter_guid(sublayer_guid, 3),
                *sublayer_guid,
                FWPM_LAYER_ALE_AUTH_CONNECT_V4,
                "Claude Sandbox Permit Loopback Proxy IPv4 TCP",
                10,
                FWP_ACTION_PERMIT,
                &mut proxy_v4_conds,
            )?;

            let mut proxy_v6_conds = [
                FwpmFilterCondition0 {
                    field_key: user_cond.field_key,
                    match_type: user_cond.match_type,
                    condition_value: user_cond.condition_value,
                },
                FwpmFilterCondition0 {
                    field_key: FWPM_CONDITION_IP_PROTOCOL,
                    match_type: FWP_MATCH_EQUAL,
                    condition_value: FwpValue0 {
                        value_type: FWP_UINT8,
                        data: FwpValueData { uint8: IPPROTO_TCP },
                    },
                },
                FwpmFilterCondition0 {
                    field_key: FWPM_CONDITION_IP_REMOTE_ADDRESS,
                    match_type: FWP_MATCH_EQUAL,
                    condition_value: FwpValue0 {
                        value_type: FWP_V6_ADDR_MASK,
                        data: FwpValueData {
                            v6_addr_mask: &mut v6_loopback,
                        },
                    },
                },
                FwpmFilterCondition0 {
                    field_key: FWPM_CONDITION_IP_REMOTE_PORT,
                    match_type: FWP_MATCH_RANGE,
                    condition_value: FwpValue0 {
                        value_type: FWP_RANGE_TYPE,
                        data: FwpValueData {
                            range_value: &mut port_range,
                        },
                    },
                },
            ];
            add_wfp_filter(
                engine,
                derived_filter_guid(sublayer_guid, 4),
                *sublayer_guid,
                FWPM_LAYER_ALE_AUTH_CONNECT_V6,
                "Claude Sandbox Permit Loopback Proxy IPv6 TCP",
                10,
                FWP_ACTION_PERMIT,
                &mut proxy_v6_conds,
            )?;
        } else {
            let _ = FwpmFilterDeleteByKey0(engine, &derived_filter_guid(sublayer_guid, 3));
            let _ = FwpmFilterDeleteByKey0(engine, &derived_filter_guid(sublayer_guid, 4));
        }

        // 5 & 6. Optional loopback permit for IPv4 & IPv6 (weight 5)
        if allow_loopback {
            let mut loop_v4_conds = [
                FwpmFilterCondition0 {
                    field_key: user_cond.field_key,
                    match_type: user_cond.match_type,
                    condition_value: user_cond.condition_value,
                },
                FwpmFilterCondition0 {
                    field_key: FWPM_CONDITION_IP_REMOTE_ADDRESS,
                    match_type: FWP_MATCH_EQUAL,
                    condition_value: FwpValue0 {
                        value_type: FWP_V4_ADDR_MASK,
                        data: FwpValueData {
                            v4_addr_mask: &mut v4_loopback,
                        },
                    },
                },
            ];
            add_wfp_filter(
                engine,
                derived_filter_guid(sublayer_guid, 5),
                *sublayer_guid,
                FWPM_LAYER_ALE_AUTH_CONNECT_V4,
                "Claude Sandbox Permit Loopback IPv4",
                5,
                FWP_ACTION_PERMIT,
                &mut loop_v4_conds,
            )?;

            let mut loop_v6_conds = [
                FwpmFilterCondition0 {
                    field_key: user_cond.field_key,
                    match_type: user_cond.match_type,
                    condition_value: user_cond.condition_value,
                },
                FwpmFilterCondition0 {
                    field_key: FWPM_CONDITION_IP_REMOTE_ADDRESS,
                    match_type: FWP_MATCH_EQUAL,
                    condition_value: FwpValue0 {
                        value_type: FWP_V6_ADDR_MASK,
                        data: FwpValueData {
                            v6_addr_mask: &mut v6_loopback,
                        },
                    },
                },
            ];
            add_wfp_filter(
                engine,
                derived_filter_guid(sublayer_guid, 6),
                *sublayer_guid,
                FWPM_LAYER_ALE_AUTH_CONNECT_V6,
                "Claude Sandbox Permit Loopback IPv6",
                5,
                FWP_ACTION_PERMIT,
                &mut loop_v6_conds,
            )?;
        } else {
            let _ = FwpmFilterDeleteByKey0(engine, &derived_filter_guid(sublayer_guid, 5));
            let _ = FwpmFilterDeleteByKey0(engine, &derived_filter_guid(sublayer_guid, 6));
        }
    }
    Ok(())
}

pub(super) enum WfpCheckState {
    Installed {
        loopback_permit_present: bool,
        proxy_loopback_permit_present: bool,
    },
    Degraded,
    Absent,
    CannotRead,
}

unsafe fn check_wfp_filter_exists(engine: Handle, key: &Guid) -> Result<bool, Dword> {
    let mut filter: *mut FwpmFilter0 = ptr::null_mut();
    let rc = FwpmFilterGetByKey0(engine, key, &mut filter);
    if !filter.is_null() {
        let mut raw = filter as *mut c_void;
        FwpmFreeMemory0(&mut raw);
    }
    if rc == 0 {
        Ok(true)
    } else if rc == FWP_E_FILTER_NOT_FOUND {
        Ok(false)
    } else {
        Err(rc)
    }
}

pub(super) fn check_wfp_sublayer_state(sublayer_guid: &str) -> Result<WfpCheckState, BackendError> {
    let guid = parse_guid_struct(sublayer_guid)?;
    unsafe {
        let mut engine: Handle = ptr::null_mut();
        let rc = FwpmEngineOpen0(
            ptr::null(),
            RPC_C_AUTHN_WINNT,
            ptr::null(),
            ptr::null(),
            &mut engine,
        );
        if rc == ERROR_ACCESS_DENIED || rc == E_ACCESSDENIED {
            return Ok(WfpCheckState::CannotRead);
        }
        if rc != 0 {
            return Ok(WfpCheckState::Absent);
        }
        let mut sublayer: *mut FwpmSublayer0 = ptr::null_mut();
        let get_rc = FwpmSubLayerGetByKey0(engine, &guid, &mut sublayer);
        if !sublayer.is_null() {
            let mut raw = sublayer as *mut c_void;
            FwpmFreeMemory0(&mut raw);
        }

        if get_rc == ERROR_ACCESS_DENIED || get_rc == E_ACCESSDENIED {
            FwpmEngineClose0(engine);
            return Ok(WfpCheckState::CannotRead);
        }

        let sublayer_present = get_rc == 0;
        let block_v4 = check_wfp_filter_exists(engine, &derived_filter_guid(&guid, 1));
        let block_v6 = check_wfp_filter_exists(engine, &derived_filter_guid(&guid, 2));
        let proxy_v4 = check_wfp_filter_exists(engine, &derived_filter_guid(&guid, 3));
        let proxy_v6 = check_wfp_filter_exists(engine, &derived_filter_guid(&guid, 4));
        let loop_v4 = check_wfp_filter_exists(engine, &derived_filter_guid(&guid, 5));
        let loop_v6 = check_wfp_filter_exists(engine, &derived_filter_guid(&guid, 6));
        FwpmEngineClose0(engine);

        let (v4_ok, v6_ok) = match (block_v4, block_v6) {
            (Ok(a), Ok(b)) => (a, b),
            (Err(e), _) | (_, Err(e)) if e == ERROR_ACCESS_DENIED || e == E_ACCESSDENIED => {
                return Ok(WfpCheckState::CannotRead);
            }
            _ => (false, false),
        };

        let loopback_permit_present = matches!(loop_v4, Ok(true)) || matches!(loop_v6, Ok(true));
        let proxy_loopback_permit_present =
            matches!(proxy_v4, Ok(true)) || matches!(proxy_v6, Ok(true));

        if sublayer_present && v4_ok && v6_ok {
            Ok(WfpCheckState::Installed {
                loopback_permit_present,
                proxy_loopback_permit_present,
            })
        } else if sublayer_present || v4_ok || v6_ok {
            Ok(WfpCheckState::Degraded)
        } else {
            Ok(WfpCheckState::Absent)
        }
    }
}

fn query_status_for(username: &str, sublayer_guid: &str) -> Result<StatusResponse, BackendError> {
    let persisted = load_wfp_config();
    let effective_user = persisted
        .as_ref()
        .and_then(|c| c.sandbox_user.as_deref())
        .filter(|u| validate_sandbox_username(u).is_ok())
        .unwrap_or(username);
    let provisioned = check_sandbox_user_exists(effective_user);
    let cred_present = check_sandbox_cred_present(effective_user);
    let wfp_state_enum = check_wfp_sublayer_state(sublayer_guid)?;
    let (wfp_state_str, wfp_present, live_loopback, live_proxy_loopback) = match wfp_state_enum {
        WfpCheckState::Installed {
            loopback_permit_present,
            proxy_loopback_permit_present,
        } => (
            "installed".to_string(),
            true,
            Some(loopback_permit_present),
            Some(proxy_loopback_permit_present),
        ),
        WfpCheckState::Degraded => ("degraded".to_string(), true, None, None),
        WfpCheckState::CannotRead => ("cannot-read".to_string(), false, None, None),
        WfpCheckState::Absent => ("absent".to_string(), false, None, None),
    };

    let allow_loopback = if let Some(live) = live_loopback {
        live
    } else if wfp_present {
        persisted.as_ref().map_or(false, |c| c.allow_loopback)
    } else {
        false
    };
    let proxy_port_range = if wfp_present && live_proxy_loopback != Some(false) {
        persisted
            .as_ref()
            .and_then(|c| c.proxy_port_range)
            .or_else(|| {
                if allow_loopback || live_proxy_loopback == Some(true) {
                    Some([DEFAULT_PROXY_PORT_START, DEFAULT_PROXY_PORT_END])
                } else {
                    None
                }
            })
    } else {
        None
    };

    let sandbox_user_sid = if provisioned {
        resolve_sandbox_user_sid(effective_user).ok()
    } else {
        None
    };
    let (ca_cert_thumb, ca_cert_pem) = if provisioned {
        load_ca_trust_record()
    } else {
        (None, None)
    };
    let filters = compute_wfp_filter_count(
        &wfp_state_str,
        proxy_port_range.is_some(),
        allow_loopback,
    );
    let hint = if wfp_state_str == "cannot-read" {
        Some("Run from an elevated prompt to enumerate BFE filters.".to_string())
    } else {
        None
    };
    let wfp_user_sid = if wfp_state_str == "installed" {
        sandbox_user_sid.clone()
    } else {
        None
    };

    Ok(StatusResponse {
        user: UserStatus {
            provisioned,
            cred_present,
            real_user_sid: current_user_sid(),
            sandbox_user: if provisioned {
                Some(effective_user.to_string())
            } else {
                None
            },
            sandbox_user_sid,
            seclogon_state: query_seclogon_state(),
            ca_cert_thumb,
            ca_cert_pem,
        },
        wfp: WfpStatus {
            state: wfp_state_str,
            allow_loopback,
            sublayer_guid: if wfp_present {
                Some(sublayer_guid.to_string())
            } else {
                None
            },
            proxy_port_range,
            filters,
            user_sid: wfp_user_sid,
            hint,
        },
    })
}

pub fn cmd_status(opts: &StatusOptions) -> Result<StatusResponse, BackendError> {
    validate_status_options(opts)?;
    let username =
        configured_sandbox_username().unwrap_or_else(|_| DEFAULT_SANDBOX_USERNAME.to_string());
    let persisted_guid = load_wfp_config().and_then(|c| c.sublayer_guid);
    let guid = opts
        .sublayer_guid
        .as_deref()
        .or(persisted_guid.as_deref())
        .unwrap_or(DEFAULT_WFP_SUBLAYER_GUID);
    query_status_for(&username, guid)
}

pub fn cmd_user_status() -> Result<UserStatus, BackendError> {
    cmd_status(&StatusOptions::default()).map(|s| s.user)
}

pub fn cmd_wfp_status(opts: &StatusOptions) -> Result<WfpStatus, BackendError> {
    cmd_status(opts).map(|s| s.wfp)
}

pub fn cmd_install(opts: &InstallOptions) -> Result<StatusResponse, BackendError> {
    validate_install_options(opts)?;
    let effective_allow_loopback = opts.allow_loopback && !opts.no_net;

    if !opts.force {
        if let Some(prev) = load_wfp_config() {
            if prev
                .sublayer_guid
                .as_deref()
                .is_some_and(|g| g.eq_ignore_ascii_case(&opts.sublayer_guid))
            {
                let port_conflict = opts.proxy_port_range_explicit
                    && prev.proxy_port_range != Some(opts.proxy_port_range);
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
        }
    }

    // R3-P0-5: Self-elevate via UAC (`ShellExecuteExW` "runas") when invoked non-elevated.
    if !opts.uac_child && !is_process_elevated() {
        let mut child_args = vec![
            "install".to_string(),
            "--uac-child".to_string(),
            "--user".to_string(),
            opts.sandbox_user.clone(),
            "--sublayer-guid".to_string(),
            opts.sublayer_guid.clone(),
            if effective_allow_loopback {
                "--allow-loopback".to_string()
            } else {
                "--no-allow-loopback".to_string()
            },
        ];
        if opts.proxy_port_range_explicit {
            child_args.push("--proxy-port-range".to_string());
            child_args.push(format!(
                "{}-{}",
                opts.proxy_port_range[0], opts.proxy_port_range[1]
            ));
        }
        if opts.no_net {
            child_args.push("--no-net".to_string());
        }
        if opts.force {
            child_args.push("--force".to_string());
        }
        let effective_sid = opts.real_user_sid.clone().or_else(current_user_sid);
        if let Some(sid) = effective_sid {
            child_args.push("--sid".to_string());
            child_args.push(sid);
        }
        let code = self_elevate_with_uac(&child_args)?;
        if code != 0 {
            return Err(BackendError {
                exit_code: code,
                message: format!("Elevated srt-win install failed with exit code {code}"),
            });
        }
        return query_status_for(&opts.sandbox_user, &opts.sublayer_guid);
    }

    // P0-5 & R3-P0-5 & S1: Provision local sandbox account + verify ownership + random password + SeInteractiveLogonRight
    provision_sandbox_user(&opts.sandbox_user)?;
    let sandbox_sid = lookup_account_sid(&opts.sandbox_user)?;

    let guid = parse_guid_struct(&opts.sublayer_guid)?;
    let mut name_w = to_wide_null("Claude Code Sandbox Sublayer");
    let mut desc_w = to_wide_null("Blocks non-proxy egress for srt-win sandbox user");

    unsafe {
        let mut engine: Handle = ptr::null_mut();
        let rc = FwpmEngineOpen0(
            ptr::null(),
            RPC_C_AUTHN_WINNT,
            ptr::null(),
            ptr::null(),
            &mut engine,
        );
        if rc == ERROR_CANCELLED {
            return Err(BackendError::uac_cancelled(
                "UAC elevation cancelled while opening WFP engine",
            ));
        }
        if rc != 0 {
            return Err(BackendError::wfp(format!(
                "FwpmEngineOpen0 failed with code 0x{rc:08x}"
            )));
        }

        // R3-P0-1: Wrap WFP sublayer + filter mutations in an atomic transaction.
        let tx_rc = FwpmTransactionBegin0(engine, 0);
        if tx_rc != 0 {
            FwpmEngineClose0(engine);
            return Err(BackendError::wfp(format!(
                "FwpmTransactionBegin0 failed with code 0x{tx_rc:08x}"
            )));
        }

        let mut tx_result: Result<(), BackendError> = (|| {
            let mut existing: *mut FwpmSublayer0 = ptr::null_mut();
            let get_rc = FwpmSubLayerGetByKey0(engine, &guid, &mut existing);
            if !existing.is_null() {
                let mut raw = existing as *mut c_void;
                FwpmFreeMemory0(&mut raw);
            }
            if get_rc != 0 {
                let sublayer = FwpmSublayer0 {
                    sub_layer_key: guid,
                    display_data: FwpmDisplayData0 {
                        name: name_w.as_mut_ptr(),
                        description: desc_w.as_mut_ptr(),
                    },
                    flags: FWPM_SUBLAYER_FLAG_PERSISTENT,
                    provider_key: ptr::null_mut(),
                    provider_data: FwpByteBlob {
                        size: 0,
                        data: ptr::null_mut(),
                    },
                    weight: 0x7FFF,
                };
                let add_rc = FwpmSubLayerAdd0(engine, &sublayer, ptr::null());
                if add_rc != 0 {
                    return Err(BackendError::wfp(format!(
                        "FwpmSubLayerAdd0 failed with code 0x{add_rc:08x}"
                    )));
                }
            }

            let install_proxy_loopback = should_install_proxy_loopback_filters(
                effective_allow_loopback,
                opts.no_net,
                opts.proxy_port_range_explicit,
            );
            install_wfp_filters(
                engine,
                &guid,
                &sandbox_sid,
                opts.proxy_port_range,
                effective_allow_loopback,
                install_proxy_loopback,
            )
        })();

        if tx_result.is_ok() {
            let commit_rc = FwpmTransactionCommit0(engine);
            if commit_rc != 0 {
                let _ = FwpmTransactionAbort0(engine);
                tx_result = Err(BackendError::wfp(format!(
                    "FwpmTransactionCommit0 failed with code 0x{commit_rc:08x}"
                )));
            }
        } else {
            let _ = FwpmTransactionAbort0(engine);
        }
        FwpmEngineClose0(engine);
        tx_result?;
    }

    // Persist actual WFP config metadata + harden state_dir() ACLs (R3-P0-3 & R3-P2-1 & S1 & H1)
    save_wfp_config(opts)?;
    let installed_proxy_range = if should_install_proxy_loopback_filters(
        effective_allow_loopback,
        opts.no_net,
        opts.proxy_port_range_explicit,
    ) {
        Some(opts.proxy_port_range)
    } else {
        None
    };

    let sb_sid_str = unsafe { sid_ptr_to_string(sandbox_sid.as_ptr()) };
    let (ca_cert_thumb, ca_cert_pem) = load_ca_trust_record();
    let filters = compute_wfp_filter_count(
        "installed",
        installed_proxy_range.is_some(),
        effective_allow_loopback,
    );

    Ok(StatusResponse {
        user: UserStatus {
            provisioned: check_sandbox_user_exists(&opts.sandbox_user),
            cred_present: check_sandbox_cred_present(&opts.sandbox_user),
            real_user_sid: opts.real_user_sid.clone().or_else(current_user_sid),
            sandbox_user: Some(opts.sandbox_user.clone()),
            sandbox_user_sid: sb_sid_str.clone(),
            seclogon_state: query_seclogon_state(),
            ca_cert_thumb,
            ca_cert_pem,
        },
        wfp: WfpStatus {
            state: "installed".to_string(),
            allow_loopback: effective_allow_loopback,
            sublayer_guid: Some(opts.sublayer_guid.clone()),
            proxy_port_range: installed_proxy_range,
            filters,
            user_sid: sb_sid_str,
            hint: None,
        },
    })
}

pub fn cmd_uninstall(opts: &UninstallOptions) -> Result<StatusResponse, BackendError> {
    validate_uninstall_options(opts)?;

    // R3-P0-5: Self-elevate via UAC (`ShellExecuteExW` "runas") when invoked non-elevated.
    if !opts.uac_child && !is_process_elevated() {
        let mut child_args = vec![
            "uninstall".to_string(),
            "--uac-child".to_string(),
            "--user".to_string(),
            opts.sandbox_user.clone(),
            "--sublayer-guid".to_string(),
            opts.sublayer_guid.clone(),
        ];
        if opts.keep_user {
            child_args.push("--keep-user".to_string());
        }
        let code = self_elevate_with_uac(&child_args)?;
        if code != 0 {
            return Err(BackendError {
                exit_code: code,
                message: format!("Elevated srt-win uninstall failed with exit code {code}"),
            });
        }
        return query_status_for(&opts.sandbox_user, &opts.sublayer_guid);
    }

    // S1: If the target account exists, verify it is genuinely a Claude Code sandbox account
    // BEFORE removing ACLs or deleting the user via NetUserDel.
    if check_sandbox_user_exists(&opts.sandbox_user) {
        verify_existing_sandbox_account_ownership(&opts.sandbox_user)?;
    }

    let guid = parse_guid_struct(&opts.sublayer_guid)?;
    let mut errors: Vec<String> = Vec::new();
    let current_sid = current_user_sid();
    // R1-H2: Load trusted `realUserSid` persisted in Admin-only `wfp-config.json` so
    // elevated uninstall refuses cross-user Low->Medium IL escalation via `denies.json`.
    let persisted_real_user_sid = load_wfp_config().and_then(|c| c.real_user_sid);

    // R3-P1-5 & P0-1 & P1-E1 & P1-E2 & S3 & H1: Revoke tracked allow_write grants (`A:`)
    // and deny ACEs (`R:`/`W:`) before removing account, checking icacls exit statuses,
    // refusing protected OS paths/reparse points/privileged owners, and using atomic
    // handle-bound Low->Medium IL restoration (NEVER blindly downgrading High/System IL).
    let (denies_file, loaded_denies) = load_tracked_denies_with_legacy_fallback();
    let legacy_denies_file = legacy_denies_state_file();
    let tracked = loaded_denies.entries;
    let tracked_identities = loaded_denies.identities;
    if !tracked.is_empty() {
        let mut remaining_tracked: BTreeMap<String, String> = BTreeMap::new();
        let mut remaining_identities: BTreeMap<String, String> = BTreeMap::new();
        match resolve_sandbox_user_sid(&opts.sandbox_user) {
            Ok(sandbox_sid) => {
                if let Err(err) = ensure_not_current_user_sid(&sandbox_sid, current_sid.as_deref())
                {
                    errors.push(err.message);
                    remaining_tracked = tracked;
                    remaining_identities = tracked_identities;
                } else {
                    match icacls_exe_path() {
                        Ok(icacls) => {
                            let sid_arg = format!("*{sandbox_sid}");
                            for (key, raw_path) in &tracked {
                                let Ok(clean_path) = sanitize_path(raw_path) else {
                                    errors.push(format!(
                                        "Invalid tracked path '{raw_path}' for '{key}' in denies.json"
                                    ));
                                    continue;
                                };
                                let path_ref = Path::new(&clean_path);
                                if !path_ref.exists() {
                                    continue;
                                }
                                if reject_symlinks_and_reparse_points(path_ref).is_err() {
                                    errors.push(format!(
                                        "Skipped symlink/reparse point '{clean_path}' during uninstall ACL cleanup"
                                    ));
                                    remaining_tracked.insert(key.clone(), raw_path.clone());
                                    if let Some(id) = tracked_identities.get(key) {
                                        remaining_identities.insert(key.clone(), id.clone());
                                    }
                                    continue;
                                }
                                let mut entry_ok = true;
                                if key.starts_with("A:") {
                                    // H1: Never trust non-elevated denies.json entries to touch OS
                                    // system paths or downgrade High/System IL targets.
                                    if is_protected_system_path_for_il_restore(&clean_path) {
                                        errors.push(format!(
                                            "Refused elevated allow_write/IL cleanup on protected system path '{clean_path}'"
                                        ));
                                        continue;
                                    }
                                    match restore_low_integrity_to_medium_atomic(
                                        path_ref,
                                        persisted_real_user_sid.as_deref(),
                                    ) {
                                        Ok(_) => {}
                                        Err(err) => {
                                            entry_ok = false;
                                            errors.push(format!(
                                                "Skipped/failed atomic Low->Medium IL restore for '{clean_path}': {}",
                                                err.message
                                            ));
                                        }
                                    }
                                    // R1-H2: Always revoke the sandbox user's Modify grant even if
                                    // IL restoration was declined for an ineligible/cross-user owner,
                                    // so sandbox write grants are never left behind on uninstall.
                                    let rm_ok = Command::new(&icacls)
                                        .arg(&clean_path)
                                        .arg("/remove:g")
                                        .arg(&sid_arg)
                                        .arg("/L")
                                        .status()
                                        .map(|s| s.success())
                                        .unwrap_or(false);
                                    if !rm_ok {
                                        entry_ok = false;
                                        errors.push(format!(
                                            "icacls /remove:g failed for '{clean_path}'"
                                        ));
                                    }
                                } else if key.starts_with("R:") || key.starts_with("W:") {
                                    let rm_ok = Command::new(&icacls)
                                        .arg(&clean_path)
                                        .arg("/remove:d")
                                        .arg(&sid_arg)
                                        .arg("/L")
                                        .status()
                                        .map(|s| s.success())
                                        .unwrap_or(false);
                                    if !rm_ok {
                                        entry_ok = false;
                                        errors.push(format!(
                                            "icacls /remove:d failed for '{clean_path}'"
                                        ));
                                    }
                                }
                                if !entry_ok {
                                    remaining_tracked.insert(key.clone(), raw_path.clone());
                                    if let Some(id) = tracked_identities.get(key) {
                                        remaining_identities.insert(key.clone(), id.clone());
                                    }
                                }
                            }
                        }
                        Err(err) => {
                            errors.push(err.message);
                            remaining_tracked = tracked;
                            remaining_identities = tracked_identities;
                        }
                    }
                }
            }
            Err(err) => {
                if check_sandbox_user_exists(&opts.sandbox_user) {
                    errors.push(err.message);
                    remaining_tracked = tracked;
                    remaining_identities = tracked_identities;
                }
            }
        }

        if remaining_tracked.is_empty() {
            for candidate in [&denies_file, &legacy_denies_file] {
                if let Err(e) = std::fs::remove_file(candidate) {
                    if e.kind() != std::io::ErrorKind::NotFound {
                        errors.push(format!(
                            "Failed to remove '{}': {e}",
                            candidate.display()
                        ));
                    }
                }
            }
        } else {
            save_tracked_denies(
                &denies_file,
                loaded_denies.schema_version.min(DENIES_SCHEMA_VERSION),
                &remaining_tracked,
                &remaining_identities,
                current_sid.as_deref(),
            );
        }
    }

    let mut wfp_clean = false;
    unsafe {
        let mut engine: Handle = ptr::null_mut();
        let rc = FwpmEngineOpen0(
            ptr::null(),
            RPC_C_AUTHN_WINNT,
            ptr::null(),
            ptr::null(),
            &mut engine,
        );
        if rc == ERROR_CANCELLED {
            return Err(BackendError::uac_cancelled(
                "UAC elevation cancelled during uninstall",
            ));
        }
        if rc != 0 {
            errors.push(format!("FwpmEngineOpen0 failed with code 0x{rc:08x}"));
        } else {
            // R3-P0-1: Wrap WFP uninstall deletions in a transaction.
            let tx_rc = FwpmTransactionBegin0(engine, 0);
            if tx_rc != 0 {
                errors.push(format!(
                    "FwpmTransactionBegin0 failed with code 0x{tx_rc:08x}"
                ));
            } else {
                let mut wfp_errs: Vec<String> = Vec::new();
                for tag in 1..=6u8 {
                    let fkey = derived_filter_guid(&guid, tag);
                    let frc = FwpmFilterDeleteByKey0(engine, &fkey);
                    if frc != 0 && frc != FWP_E_FILTER_NOT_FOUND {
                        wfp_errs.push(format!(
                            "FwpmFilterDeleteByKey0 (tag {tag}) failed with code 0x{frc:08x}"
                        ));
                    }
                }
                let sl_rc = FwpmSubLayerDeleteByKey0(engine, &guid);
                if sl_rc != 0 && sl_rc != FWP_E_SUBLAYER_NOT_FOUND {
                    wfp_errs.push(format!(
                        "FwpmSubLayerDeleteByKey0 failed with code 0x{sl_rc:08x}"
                    ));
                }
                if wfp_errs.is_empty() {
                    let commit_rc = FwpmTransactionCommit0(engine);
                    if commit_rc != 0 {
                        let _ = FwpmTransactionAbort0(engine);
                        errors.push(format!(
                            "FwpmTransactionCommit0 failed with code 0x{commit_rc:08x}"
                        ));
                    } else {
                        wfp_clean = true;
                    }
                } else {
                    let _ = FwpmTransactionAbort0(engine);
                    errors.extend(wfp_errs);
                }
            }
            FwpmEngineClose0(engine);
        }

        if !opts.keep_user {
            let target = to_wide_null(&cred_target_name(&opts.sandbox_user));
            if CredDeleteW(target.as_ptr(), CRED_TYPE_GENERIC, 0) == FALSE {
                let cerr = GetLastError();
                if cerr != ERROR_NOT_FOUND {
                    errors.push(format!(
                        "CredDeleteW for '{}' failed with error {cerr}",
                        opts.sandbox_user
                    ));
                }
            }

            let wide_user = to_wide_null(&opts.sandbox_user);
            let del_rc = NetUserDel(ptr::null(), wide_user.as_ptr());
            if del_rc != NERR_SUCCESS && del_rc != NERR_USER_NOT_FOUND {
                errors.push(format!(
                    "NetUserDel for '{}' failed with code {del_rc}",
                    opts.sandbox_user
                ));
            }
        }
    }

    if !opts.keep_user {
        clear_ca_trust_record();
        let holders = acl_holders_state_file();
        if reject_symlinks_and_reparse_points(&holders).is_ok() {
            let _ = std::fs::remove_file(holders);
        }
    }

    if wfp_clean {
        let cfg_file = wfp_config_file();
        if reject_symlinks_and_reparse_points(&cfg_file).is_ok() {
            let _ = std::fs::remove_file(cfg_file);
        }
    }

    if !errors.is_empty() {
        return Err(BackendError::runtime(format!(
            "Uninstall failed: {}",
            errors.join("; ")
        )));
    }

    query_status_for(&opts.sandbox_user, &opts.sublayer_guid)
}

pub fn cmd_wfp_verify(opts: &WfpVerifyOptions) -> Result<WfpVerifyResponse, BackendError> {
    validate_wfp_verify_options(opts)?;
    // P0-5: Run egress probe under the sandbox user token (LogonUserW + ImpersonateLoggedOnUser),
    // NEVER under the unsandboxed real user's token.
    let sandbox_user = configured_sandbox_username()?;
    let sandbox_token = logon_sandbox_user(&sandbox_user)?;
    let write_restricted = unsafe { create_sandbox_restricted_token(sandbox_token.0).is_ok() };

    let probe_status = {
        if unsafe { ImpersonateLoggedOnUser(sandbox_token.0) } == FALSE {
            return Err(BackendError::wfp(format!(
                "ImpersonateLoggedOnUser failed with error {}",
                unsafe { GetLastError() }
            )));
        }
        let _impersonation = ImpersonationGuard;

        // R3-P2-2: Only WSAEACCES (10013) proves WFP blocked egress; timeout/unreachable is "not-run".
        let probe_addr = |addr: SocketAddr| -> String {
            match TcpStream::connect_timeout(&addr, Duration::from_millis(1200)) {
                Ok(_) => "allowed".to_string(),
                Err(e) => classify_wfp_connect_error(e.raw_os_error()).to_string(),
            }
        };

        match opts.target.to_socket_addrs() {
            Ok(mut addrs) => {
                if let Some(addr) = addrs.next() {
                    probe_addr(addr)
                } else {
                    "not-run".to_string()
                }
            }
            Err(_) => {
                if let Ok(addr) = opts.target.parse::<SocketAddr>() {
                    probe_addr(addr)
                } else {
                    "not-run".to_string()
                }
            }
        }
    };

    Ok(WfpVerifyResponse {
        egress_probe: probe_status,
        target: opts.target.clone(),
        write_restricted_token: write_restricted,
    })
}

pub fn cmd_profile_forget(
    opts: &ProfileForgetOptions,
) -> Result<ProfileForgetResponse, BackendError> {
    validate_profile_forget_options(opts)?;
    // S1: Prefer Win32 GetUserProfileDirectoryW over mutable USERPROFILE env var.
    let Some(raw_profile_dir) = resolve_trusted_user_profile_dir()
        .or_else(|| std::env::var("USERPROFILE").ok())
    else {
        return Ok(ProfileForgetResponse {
            cleared: false,
            deferred: false,
        });
    };
    // P0-6 & S1: Sanitize profile path and reject symlinks/reparse points BEFORE invoking icacls.exe.
    let profile_dir = sanitize_path(&raw_profile_dir).map_err(BackendError::validation)?;
    reject_symlinks_and_reparse_points(Path::new(&profile_dir))
        .map_err(BackendError::validation)?;

    // P0-2: Resolve sandbox account SID (NEVER fall back to current_user_sid!) and refuse self-SID
    let sid = match opts.sid.as_deref() {
        Some(s) => s.to_string(),
        None => {
            let sandbox_user = configured_sandbox_username()?;
            resolve_sandbox_user_sid(&sandbox_user)?
        }
    };
    let current_sid = current_user_sid();
    ensure_not_current_user_sid(&sid, current_sid.as_deref())?;

    let icacls = icacls_exe_path()?;
    let status = Command::new(&icacls)
        .arg(&profile_dir)
        .arg("/remove:g")
        .arg(format!("*{sid}"))
        .arg("/L")
        .status()
        .map_err(|e| BackendError::runtime(format!("Failed to invoke icacls.exe: {e}")))?;

    Ok(ProfileForgetResponse {
        cleared: status.success(),
        deferred: !status.success(),
    })
}
