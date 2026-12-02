use super::BackendError;
use crate::security::validate_guid;
use std::ffi::{c_void, OsStr};
use std::os::windows::ffi::OsStrExt;
use std::ptr;

pub(super) type Handle = *mut c_void;
pub(super) type Bool = i32;
pub(super) type Dword = u32;
pub(super) type Word = u16;
pub(super) type UlongPtr = usize;
pub(super) type SizeT = usize;
pub(super) type Lpwstr = *mut u16;
pub(super) type Lpcwstr = *const u16;

pub(super) const FALSE: Bool = 0;
pub(super) const TRUE: Bool = 1;
pub(super) const INFINITE: Dword = 0xFFFF_FFFF;

pub(super) const TOKEN_ASSIGN_PRIMARY: Dword = 0x0001;
pub(super) const TOKEN_DUPLICATE: Dword = 0x0002;
pub(super) const TOKEN_QUERY: Dword = 0x0008;
pub(super) const TOKEN_ADJUST_PRIVILEGES: Dword = 0x0020;
pub(super) const TOKEN_ADJUST_DEFAULT: Dword = 0x0080;
pub(super) const SE_PRIVILEGE_ENABLED: Dword = 0x0000_0002;
pub(super) const TOKEN_USER_INFO_CLASS: Dword = 1;
pub(super) const TOKEN_ELEVATION_INFO_CLASS: Dword = 20;
pub(super) const TOKEN_INTEGRITY_LEVEL_INFO_CLASS: Dword = 25;
pub(super) const SE_GROUP_INTEGRITY: Dword = 0x0000_0020;

pub(super) const DISABLE_MAX_PRIVILEGE: Dword = 0x1;
pub(super) const WRITE_RESTRICTED: Dword = 0x8;

pub(super) const LOGON32_LOGON_INTERACTIVE: Dword = 2;
pub(super) const LOGON32_PROVIDER_DEFAULT: Dword = 0;
pub(super) const LOGON_WITH_PROFILE: Dword = 0x0000_0001;

pub(super) const CREATE_SUSPENDED: Dword = 0x0000_0004;
pub(super) const CREATE_UNICODE_ENVIRONMENT: Dword = 0x0000_0400;

pub(super) const STARTF_USESTDHANDLES: Dword = 0x0000_0100;
pub(super) const STD_INPUT_HANDLE: Dword = (-10i32) as Dword;
pub(super) const STD_OUTPUT_HANDLE: Dword = (-11i32) as Dword;
pub(super) const STD_ERROR_HANDLE: Dword = (-12i32) as Dword;
pub(super) const HANDLE_FLAG_INHERIT: Dword = 0x0000_0001;
pub(super) const INVALID_HANDLE_VALUE: Handle = (-1isize) as Handle;

pub(super) const FILE_ATTRIBUTE_DIRECTORY: Dword = 0x0000_0010;
pub(super) const FILE_ATTRIBUTE_REPARSE_POINT: Dword = 0x0000_0400;
pub(super) const FILE_SHARE_READ: Dword = 0x0000_0001;
pub(super) const FILE_SHARE_WRITE: Dword = 0x0000_0002;
pub(super) const FILE_SHARE_DELETE: Dword = 0x0000_0004;
pub(super) const OPEN_EXISTING: Dword = 3;
pub(super) const FILE_FLAG_BACKUP_SEMANTICS: Dword = 0x0200_0000;
pub(super) const FILE_FLAG_OPEN_REPARSE_POINT: Dword = 0x0020_0000;
pub(super) const READ_CONTROL: Dword = 0x0002_0000;
pub(super) const WRITE_DAC: Dword = 0x0004_0000;
pub(super) const WRITE_OWNER: Dword = 0x0008_0000;

pub(super) const SE_FILE_OBJECT: Dword = 1;
pub(super) const OWNER_SECURITY_INFORMATION: Dword = 0x0000_0001;
pub(super) const DACL_SECURITY_INFORMATION: Dword = 0x0000_0004;
pub(super) const LABEL_SECURITY_INFORMATION: Dword = 0x0000_0010;
pub(super) const PROTECTED_DACL_SECURITY_INFORMATION: Dword = 0x8000_0000;
pub(super) const SE_DACL_PROTECTED: u16 = 0x1000;
pub(super) const ACL_SIZE_INFORMATION_CLASS: Dword = 2;
pub(super) const ACCESS_DENIED_ACE_TYPE: u8 = 1;
pub(super) const SYSTEM_MANDATORY_LABEL_ACE_TYPE: u8 = 0x11;
pub(super) const SYSTEM_MANDATORY_LABEL_NO_WRITE_UP: Dword = 0x0000_0001;
pub(super) const OBJECT_INHERIT_ACE: u8 = 0x01;
pub(super) const CONTAINER_INHERIT_ACE: u8 = 0x02;
pub(super) const INHERIT_ONLY_ACE: u8 = 0x08;
pub(super) const INHERITED_ACE: u8 = 0x10;
pub(super) const MAXDWORD: Dword = 0xFFFF_FFFF;
pub(super) const IPPROTO_TCP: u8 = 6;

/// Required deny-read bits (`FILE_READ_DATA | FILE_READ_EA | FILE_READ_ATTRIBUTES | READ_CONTROL`).
pub(super) const REQUIRED_DENY_READ_MASK: Dword = 0x0002_0089;
/// Full deny-read mask matching `icacls /deny *SID:R` (`FILE_GENERIC_READ`).
pub(super) const DENY_READ_ACCESS_MASK: Dword = 0x0012_0089;
/// Granular write-only deny mask matching `DENY_WRITE_PERM = "(WD,AD,WEA,WA,DE,DC,WDAC,WO)"`
/// without `SYNCHRONIZE` (0x0010_0000).
pub(super) const DENY_WRITE_ACCESS_MASK: Dword = 0x000D_0156;

pub(super) const SEE_MASK_NOCLOSEPROCESS: Dword = 0x0000_0040;
pub(super) const SEE_MASK_NO_CONSOLE: Dword = 0x0000_8000;
pub(super) const SW_HIDE: i32 = 0;

pub(super) const POLICY_CREATE_ACCOUNT: Dword = 0x0000_0010;
pub(super) const POLICY_LOOKUP_NAMES: Dword = 0x0000_0800;
pub(super) const STATUS_SUCCESS: i32 = 0;

pub(super) const JOB_OBJECT_BASIC_UI_RESTRICTIONS: Dword = 4;
pub(super) const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION: Dword = 9;
pub(super) const JOB_OBJECT_LIMIT_ACTIVE_PROCESS: Dword = 0x0000_0008;
pub(super) const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: Dword = 0x0000_2000;
pub(super) const JOB_OBJECT_UILIMIT_HANDLES: Dword = 0x0000_0001;
pub(super) const JOB_OBJECT_UILIMIT_READCLIPBOARD: Dword = 0x0000_0002;
pub(super) const JOB_OBJECT_UILIMIT_WRITECLIPBOARD: Dword = 0x0000_0004;
pub(super) const JOB_OBJECT_UILIMIT_GLOBALATOMS: Dword = 0x0000_0020;
pub(super) const JOB_OBJECT_UILIMIT_DESKTOP: Dword = 0x0000_0040;

pub(super) const SC_MANAGER_CONNECT: Dword = 0x0001;
pub(super) const SERVICE_QUERY_CONFIG: Dword = 0x0001;
pub(super) const SERVICE_QUERY_STATUS: Dword = 0x0004;
pub(super) const SERVICE_STOPPED: Dword = 1;
pub(super) const SERVICE_RUNNING: Dword = 4;
pub(super) const SERVICE_DISABLED: Dword = 4;

pub(super) const CRED_TYPE_GENERIC: Dword = 1;
pub(super) const CRED_PERSIST_LOCAL_MACHINE: Dword = 2;

pub(super) const ERROR_ACCESS_DENIED: Dword = 5;
pub(super) const ERROR_INSUFFICIENT_BUFFER: Dword = 122;
pub(super) const ERROR_NOT_FOUND: Dword = 1168;
pub(super) const ERROR_CANCELLED: Dword = 1223;
pub(super) const ERROR_NOT_ALL_ASSIGNED: Dword = 1300;
pub(super) const ERROR_PRIVILEGE_NOT_HELD: Dword = 1314;
pub(super) const E_ACCESSDENIED: Dword = 0x8007_0005;

pub(super) const NERR_SUCCESS: Dword = 0;
pub(super) const NERR_USER_NOT_FOUND: Dword = 2221;
pub(super) const NERR_USER_EXISTS: Dword = 2224;
pub(super) const LG_INCLUDE_INDIRECT: Dword = 1;
pub(super) const MAX_PREFERRED_LENGTH: Dword = 0xFFFF_FFFF;

pub(super) const USER_PRIV_USER: Dword = 1;
pub(super) const UF_SCRIPT: Dword = 0x0001;
pub(super) const UF_PASSWD_CANT_CHANGE: Dword = 0x0040;
pub(super) const UF_NORMAL_ACCOUNT: Dword = 0x0200;
pub(super) const UF_DONT_EXPIRE_PASSWD: Dword = 0x0001_0000;

pub(super) const BCRYPT_USE_SYSTEM_PREFERRED_RNG: Dword = 0x0000_0002;

pub(super) const SECURITY_DESCRIPTOR_REVISION: Dword = 1;
pub(super) const ACL_REVISION: Dword = 2;
pub(super) const FWP_ACTRL_MATCH: Dword = 0x0000_0001;

pub(super) const RPC_C_AUTHN_WINNT: Dword = 10;
pub(super) const FWPM_SUBLAYER_FLAG_PERSISTENT: u32 = 0x0000_0001;
pub(super) const FWPM_FILTER_FLAG_PERSISTENT: u32 = 0x0000_0001;
pub(super) const FWP_E_FILTER_NOT_FOUND: Dword = 0x8032_0003;
pub(super) const FWP_E_SUBLAYER_NOT_FOUND: Dword = 0x8032_0007;

pub(super) const FWP_UINT8: u32 = 1;
pub(super) const FWP_UINT16: u32 = 2;
pub(super) const FWP_SECURITY_DESCRIPTOR_TYPE: u32 = 14;
pub(super) const FWP_V4_ADDR_MASK: u32 = 0x100;
pub(super) const FWP_V6_ADDR_MASK: u32 = 0x101;
pub(super) const FWP_RANGE_TYPE: u32 = 0x102;

pub(super) const FWP_MATCH_EQUAL: u32 = 0;
pub(super) const FWP_MATCH_RANGE: u32 = 5;

pub(super) const FWP_ACTION_BLOCK: u32 = 0x0000_1001;
pub(super) const FWP_ACTION_PERMIT: u32 = 0x0000_1002;

pub(super) const KF_FLAG_DEFAULT: Dword = 0;

/// `FOLDERID_ProgramData = {62AB5D82-FDC1-4DC3-A9DD-070D1D495D97}`.
pub(super) const FOLDERID_PROGRAM_DATA: Guid = Guid {
    data1: 0x62AB_5D82,
    data2: 0xFDC1,
    data3: 0x4DC3,
    data4: [0xA9, 0xDD, 0x07, 0x0D, 0x1D, 0x49, 0x5D, 0x97],
};

pub(super) const FWPM_LAYER_ALE_AUTH_CONNECT_V4: Guid = Guid {
    data1: 0xc38d_57d1,
    data2: 0x05a7,
    data3: 0x4c33,
    data4: [0x90, 0x4f, 0x7f, 0xbc, 0xee, 0xe6, 0x0e, 0x82],
};
pub(super) const FWPM_LAYER_ALE_AUTH_CONNECT_V6: Guid = Guid {
    data1: 0x4a72_393b,
    data2: 0x319f,
    data3: 0x44bc,
    data4: [0x84, 0xc3, 0xba, 0x54, 0xdc, 0xb3, 0xb6, 0xb4],
};
pub(super) const FWPM_CONDITION_ALE_USER_ID: Guid = Guid {
    data1: 0xaf04_3a0a,
    data2: 0xb34d,
    data3: 0x4f86,
    data4: [0x97, 0x9c, 0xc9, 0x03, 0x71, 0xaf, 0x6e, 0x66],
};
pub(super) const FWPM_CONDITION_IP_REMOTE_ADDRESS: Guid = Guid {
    data1: 0xb235_ae9a,
    data2: 0x1d64,
    data3: 0x49b8,
    data4: [0xa4, 0x4c, 0x5f, 0xf3, 0xd9, 0x09, 0x50, 0x45],
};
pub(super) const FWPM_CONDITION_IP_REMOTE_PORT: Guid = Guid {
    data1: 0xc35a_604d,
    data2: 0xd22b,
    data3: 0x4e1a,
    data4: [0x91, 0xb4, 0x68, 0xf6, 0x74, 0xee, 0x67, 0x4b],
};
pub(super) const FWPM_CONDITION_IP_PROTOCOL: Guid = Guid {
    data1: 0x3971_ef2b,
    data2: 0x623e,
    data3: 0x4f9a,
    data4: [0x8c, 0xb1, 0x6e, 0x79, 0xb8, 0x06, 0xb9, 0xa7],
};

#[repr(C)]
#[derive(Clone, Copy)]
pub(super) struct Guid {
    pub data1: u32,
    pub data2: u16,
    pub data3: u16,
    pub data4: [u8; 8],
}

#[repr(C)]
#[allow(dead_code)]
pub(super) struct SidAndAttributes {
    pub sid: *mut c_void,
    pub attributes: Dword,
}

#[repr(C)]
pub(super) struct TokenUser {
    pub user: SidAndAttributes,
}

#[repr(C)]
pub(super) struct TokenElevation {
    pub token_is_elevated: Dword,
}

#[repr(C)]
pub(super) struct TokenMandatoryLabel {
    pub label: SidAndAttributes,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub(super) struct Luid {
    pub low_part: Dword,
    pub high_part: i32,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub(super) struct LuidAndAttributes {
    pub luid: Luid,
    pub attributes: Dword,
}

#[repr(C)]
pub(super) struct TokenPrivileges {
    pub privilege_count: Dword,
    pub privileges: [LuidAndAttributes; 1],
}

#[repr(C)]
pub(super) struct LsaUnicodeString {
    pub length: u16,
    pub maximum_length: u16,
    pub buffer: Lpwstr,
}

#[repr(C)]
pub(super) struct LsaObjectAttributes {
    pub length: Dword,
    pub root_directory: Handle,
    pub object_name: *mut LsaUnicodeString,
    pub attributes: Dword,
    pub security_descriptor: *mut c_void,
    pub security_quality_of_service: *mut c_void,
}

#[repr(C)]
#[allow(dead_code)]
pub(super) struct QueryServiceConfigW {
    pub dw_service_type: Dword,
    pub dw_start_type: Dword,
    pub dw_error_control: Dword,
    pub lp_binary_path_name: Lpwstr,
    pub lp_load_order_group: Lpwstr,
    pub dw_tag_id: Dword,
    pub lp_dependencies: Lpwstr,
    pub lp_service_start_name: Lpwstr,
    pub lp_display_name: Lpwstr,
}

#[repr(C)]
pub(super) struct ShellExecuteInfoW {
    pub cb_size: Dword,
    pub f_mask: Dword,
    pub hwnd: Handle,
    pub lp_verb: Lpcwstr,
    pub lp_file: Lpcwstr,
    pub lp_parameters: Lpcwstr,
    pub lp_directory: Lpcwstr,
    pub n_show: i32,
    pub h_inst_app: Handle,
    pub lp_id_list: *mut c_void,
    pub lp_class: Lpcwstr,
    pub hkey_class: Handle,
    pub dw_hot_key: Dword,
    pub h_icon_or_monitor: Handle,
    pub h_process: Handle,
}

#[repr(C)]
#[allow(dead_code)]
pub(super) struct FileTime {
    pub dw_low_date_time: Dword,
    pub dw_high_date_time: Dword,
}

#[repr(C)]
#[allow(dead_code)]
pub(super) struct ByHandleFileInformation {
    pub dw_file_attributes: Dword,
    pub ft_creation_time: FileTime,
    pub ft_last_access_time: FileTime,
    pub ft_last_write_time: FileTime,
    pub dw_volume_serial_number: Dword,
    pub n_file_size_high: Dword,
    pub n_file_size_low: Dword,
    pub n_number_of_links: Dword,
    pub n_file_index_high: Dword,
    pub n_file_index_low: Dword,
}

#[repr(C)]
pub(super) struct AclSizeInformation {
    pub ace_count: Dword,
    pub acl_bytes_in_use: Dword,
    pub acl_bytes_free: Dword,
}

#[repr(C)]
pub(super) struct AceHeader {
    pub ace_type: u8,
    pub ace_flags: u8,
    pub ace_size: u16,
}

#[repr(C)]
pub(super) struct AccessDeniedAce {
    pub header: AceHeader,
    pub mask: Dword,
    pub sid_start: Dword,
}

#[repr(C)]
#[allow(dead_code)]
pub(super) struct CredentialW {
    pub flags: Dword,
    pub cred_type: Dword,
    pub target_name: Lpwstr,
    pub comment: Lpwstr,
    pub last_written: FileTime,
    pub credential_blob_size: Dword,
    pub credential_blob: *mut u8,
    pub persist: Dword,
    pub attribute_count: Dword,
    pub attributes: *mut c_void,
    pub target_alias: Lpwstr,
    pub user_name: Lpwstr,
}

#[repr(C)]
#[allow(dead_code)]
pub(super) struct UserInfo1 {
    pub usri1_name: Lpwstr,
    pub usri1_password: Lpwstr,
    pub usri1_password_age: Dword,
    pub usri1_priv: Dword,
    pub usri1_home_dir: Lpwstr,
    pub usri1_comment: Lpwstr,
    pub usri1_flags: Dword,
    pub usri1_script_path: Lpwstr,
}

#[repr(C)]
#[allow(dead_code)]
pub(super) struct UserInfo1003 {
    pub usri1003_password: Lpwstr,
}

#[repr(C)]
pub(super) struct LocalGroupUsersInfo0 {
    pub lgrui0_name: Lpwstr,
}

#[repr(C)]
#[allow(dead_code)]
pub(super) struct ServiceStatus {
    pub dw_service_type: Dword,
    pub dw_current_state: Dword,
    pub dw_controls_accepted: Dword,
    pub dw_win32_exit_code: Dword,
    pub dw_service_specific_exit_code: Dword,
    pub dw_check_point: Dword,
    pub dw_wait_hint: Dword,
}

#[repr(C)]
#[allow(dead_code)]
pub(super) struct StartupInfoW {
    pub cb: Dword,
    pub lp_reserved: Lpwstr,
    pub lp_desktop: Lpwstr,
    pub lp_title: Lpwstr,
    pub dw_x: Dword,
    pub dw_y: Dword,
    pub dw_x_size: Dword,
    pub dw_y_size: Dword,
    pub dw_x_count_chars: Dword,
    pub dw_y_count_chars: Dword,
    pub dw_fill_attribute: Dword,
    pub dw_flags: Dword,
    pub w_show_window: Word,
    pub cb_reserved2: Word,
    pub lp_reserved2: *mut u8,
    pub h_std_input: Handle,
    pub h_std_output: Handle,
    pub h_std_error: Handle,
}

#[repr(C)]
#[allow(dead_code)]
pub(super) struct ProcessInformation {
    pub h_process: Handle,
    pub h_thread: Handle,
    pub dw_process_id: Dword,
    pub dw_thread_id: Dword,
}

#[repr(C)]
#[allow(dead_code)]
pub(super) struct IoCounters {
    pub read_operation_count: u64,
    pub write_operation_count: u64,
    pub other_operation_count: u64,
    pub read_transfer_count: u64,
    pub write_transfer_count: u64,
    pub other_transfer_count: u64,
}

#[repr(C)]
#[allow(dead_code)]
pub(super) struct JobObjectBasicLimitInformation {
    pub per_process_user_time_limit: i64,
    pub per_job_user_time_limit: i64,
    pub limit_flags: Dword,
    pub minimum_working_set_size: SizeT,
    pub maximum_working_set_size: SizeT,
    pub active_process_limit: Dword,
    pub affinity: UlongPtr,
    pub priority_class: Dword,
    pub scheduling_class: Dword,
}

#[repr(C)]
#[allow(dead_code)]
pub(super) struct JobObjectExtendedLimitInformation {
    pub basic_limit_information: JobObjectBasicLimitInformation,
    pub io_info: IoCounters,
    pub process_memory_limit: SizeT,
    pub job_memory_limit: SizeT,
    pub peak_process_memory_used: SizeT,
    pub peak_job_memory_used: SizeT,
}

#[repr(C)]
#[allow(dead_code)]
pub(super) struct JobObjectBasicUiRestrictions {
    pub ui_restrictions_class: Dword,
}

#[repr(C)]
#[allow(dead_code)]
pub(super) struct FwpmDisplayData0 {
    pub name: Lpwstr,
    pub description: Lpwstr,
}

#[repr(C)]
#[allow(dead_code)]
pub(super) struct FwpmSublayer0 {
    pub sub_layer_key: Guid,
    pub display_data: FwpmDisplayData0,
    pub flags: u32,
    pub provider_key: *mut Guid,
    pub provider_data: FwpByteBlob,
    pub weight: u16,
}

#[repr(C)]
#[allow(dead_code)]
pub(super) struct FwpByteBlob {
    pub size: u32,
    pub data: *mut u8,
}

#[repr(C)]
#[allow(dead_code)]
pub(super) struct FwpV4AddrAndMask {
    pub addr: u32,
    pub mask: u32,
}

#[repr(C)]
#[allow(dead_code)]
pub(super) struct FwpV6AddrAndMask {
    pub addr: [u8; 16],
    pub prefix_length: u8,
}

#[repr(C)]
#[derive(Clone, Copy)]
#[allow(dead_code)]
pub(super) union FwpValueData {
    pub uint8: u8,
    pub uint16: u16,
    pub byte_blob: *mut FwpByteBlob,
    pub v4_addr_mask: *mut FwpV4AddrAndMask,
    pub v6_addr_mask: *mut FwpV6AddrAndMask,
    pub range_value: *mut FwpRange0,
}

#[repr(C)]
#[derive(Clone, Copy)]
#[allow(dead_code)]
pub(super) struct FwpValue0 {
    pub value_type: u32,
    pub data: FwpValueData,
}

#[repr(C)]
#[allow(dead_code)]
pub(super) struct FwpRange0 {
    pub value_low: FwpValue0,
    pub value_high: FwpValue0,
}

#[repr(C)]
#[allow(dead_code)]
pub(super) struct FwpmFilterCondition0 {
    pub field_key: Guid,
    pub match_type: u32,
    pub condition_value: FwpValue0,
}

#[repr(C)]
#[allow(dead_code)]
pub(super) struct FwpmAction0 {
    pub action_type: u32,
    pub filter_type: Guid,
}

#[repr(C)]
#[allow(dead_code)]
pub(super) struct FwpmFilterContext {
    pub raw: [u64; 2],
}

#[repr(C)]
#[allow(dead_code)]
pub(super) struct FwpmFilter0 {
    pub filter_key: Guid,
    pub display_data: FwpmDisplayData0,
    pub flags: u32,
    pub provider_key: *mut Guid,
    pub provider_data: FwpByteBlob,
    pub layer_key: Guid,
    pub sub_layer_key: Guid,
    pub weight: FwpValue0,
    pub num_filter_conditions: u32,
    pub filter_condition: *mut FwpmFilterCondition0,
    pub action: FwpmAction0,
    pub context: FwpmFilterContext,
    pub reserved: *mut Guid,
    pub filter_id: u64,
    pub effective_weight: FwpValue0,
}

#[link(name = "advapi32")]
extern "system" {
    pub(super) fn OpenProcessToken(
        process_handle: Handle,
        desired_access: Dword,
        token_handle: *mut Handle,
    ) -> Bool;
    pub(super) fn CreateRestrictedToken(
        existing_token_handle: Handle,
        flags: Dword,
        disable_sid_count: Dword,
        sids_to_disable: *const c_void,
        delete_privilege_count: Dword,
        privileges_to_delete: *const c_void,
        restricted_sid_count: Dword,
        sids_to_restrict: *const c_void,
        new_token_handle: *mut Handle,
    ) -> Bool;
    pub(super) fn LogonUserW(
        lpsz_username: Lpcwstr,
        lpsz_domain: Lpcwstr,
        lpsz_password: Lpcwstr,
        dw_logon_type: Dword,
        dw_logon_provider: Dword,
        ph_token: *mut Handle,
    ) -> Bool;
    pub(super) fn ImpersonateLoggedOnUser(h_token: Handle) -> Bool;
    pub(super) fn RevertToSelf() -> Bool;
    pub(super) fn CreateProcessAsUserW(
        h_token: Handle,
        lp_application_name: Lpcwstr,
        lp_command_line: Lpwstr,
        lp_process_attributes: *const c_void,
        lp_thread_attributes: *const c_void,
        b_inherit_handles: Bool,
        dw_creation_flags: Dword,
        lp_environment: *const c_void,
        lp_current_directory: Lpcwstr,
        lp_startup_info: *const StartupInfoW,
        lp_process_information: *mut ProcessInformation,
    ) -> Bool;
    pub(super) fn CreateProcessWithTokenW(
        h_token: Handle,
        dw_logon_flags: Dword,
        lp_application_name: Lpcwstr,
        lp_command_line: Lpwstr,
        dw_creation_flags: Dword,
        lp_environment: *const c_void,
        lp_current_directory: Lpcwstr,
        lp_startup_info: *const StartupInfoW,
        lp_process_information: *mut ProcessInformation,
    ) -> Bool;
    pub(super) fn CreateProcessWithLogonW(
        lp_username: Lpcwstr,
        lp_domain: Lpcwstr,
        lp_password: Lpcwstr,
        dw_logon_flags: Dword,
        lp_application_name: Lpcwstr,
        lp_command_line: Lpwstr,
        dw_creation_flags: Dword,
        lp_environment: *const c_void,
        lp_current_directory: Lpcwstr,
        lp_startup_info: *const StartupInfoW,
        lp_process_information: *mut ProcessInformation,
    ) -> Bool;
    pub(super) fn GetTokenInformation(
        token_handle: Handle,
        token_information_class: Dword,
        token_information: *mut c_void,
        token_information_length: Dword,
        return_length: *mut Dword,
    ) -> Bool;
    pub(super) fn SetTokenInformation(
        token_handle: Handle,
        token_information_class: Dword,
        token_information: *const c_void,
        token_information_length: Dword,
    ) -> Bool;
    pub(super) fn LookupPrivilegeValueW(
        lp_system_name: Lpcwstr,
        lp_name: Lpcwstr,
        lp_luid: *mut Luid,
    ) -> Bool;
    pub(super) fn AdjustTokenPrivileges(
        token_handle: Handle,
        disable_all_privileges: Bool,
        new_state: *const TokenPrivileges,
        buffer_length: Dword,
        previous_state: *mut TokenPrivileges,
        return_length: *mut Dword,
    ) -> Bool;
    pub(super) fn GetLengthSid(p_sid: *mut c_void) -> Dword;
    pub(super) fn EqualSid(p_sid1: *const c_void, p_sid2: *const c_void) -> Bool;
    pub(super) fn LookupAccountNameW(
        lp_system_name: Lpcwstr,
        lp_account_name: Lpcwstr,
        sid: *mut c_void,
        cb_sid: *mut Dword,
        referenced_domain_name: Lpwstr,
        cch_referenced_domain_name: *mut Dword,
        pe_use: *mut Dword,
    ) -> Bool;
    pub(super) fn LookupAccountSidW(
        lp_system_name: Lpcwstr,
        lp_sid: *const c_void,
        lp_name: Lpwstr,
        cch_name: *mut Dword,
        lp_referenced_domain_name: Lpwstr,
        cch_referenced_domain_name: *mut Dword,
        pe_use: *mut Dword,
    ) -> Bool;
    pub(super) fn ConvertSidToStringSidW(sid: *const c_void, string_sid: *mut Lpwstr) -> Bool;
    pub(super) fn ConvertStringSidToSidW(string_sid: Lpcwstr, sid: *mut *mut c_void) -> Bool;
    pub(super) fn LsaOpenPolicy(
        system_name: *const LsaUnicodeString,
        object_attributes: *const LsaObjectAttributes,
        desired_access: Dword,
        policy_handle: *mut Handle,
    ) -> i32;
    pub(super) fn LsaAddAccountRights(
        policy_handle: Handle,
        account_sid: *mut c_void,
        user_rights: *const LsaUnicodeString,
        count_of_rights: Dword,
    ) -> i32;
    pub(super) fn LsaClose(object_handle: Handle) -> i32;
    pub(super) fn InitializeSecurityDescriptor(
        p_security_descriptor: *mut c_void,
        dw_revision: Dword,
    ) -> Bool;
    pub(super) fn GetSecurityDescriptorControl(
        p_security_descriptor: *const c_void,
        p_control: *mut u16,
        lpdw_revision: *mut Dword,
    ) -> Bool;
    pub(super) fn InitializeAcl(
        p_acl: *mut c_void,
        n_acl_length: Dword,
        dw_acl_revision: Dword,
    ) -> Bool;
    pub(super) fn GetAclInformation(
        p_acl: *const c_void,
        p_acl_information: *mut c_void,
        n_acl_information_length: Dword,
        dw_acl_information_class: Dword,
    ) -> Bool;
    pub(super) fn GetAce(
        p_acl: *const c_void,
        dw_ace_index: Dword,
        p_ace: *mut *mut c_void,
    ) -> Bool;
    pub(super) fn AddAce(
        p_acl: *mut c_void,
        dw_ace_revision: Dword,
        dw_starting_ace_index: Dword,
        p_ace_list: *const c_void,
        n_ace_list_length: Dword,
    ) -> Bool;
    pub(super) fn AddAccessAllowedAce(
        p_acl: *mut c_void,
        dw_ace_revision: Dword,
        access_mask: Dword,
        p_sid: *mut c_void,
    ) -> Bool;
    pub(super) fn AddAccessDeniedAceEx(
        p_acl: *mut c_void,
        dw_ace_revision: Dword,
        ace_flags: Dword,
        access_mask: Dword,
        p_sid: *mut c_void,
    ) -> Bool;
    pub(super) fn AddMandatoryAce(
        p_acl: *mut c_void,
        dw_ace_revision: Dword,
        ace_flags: Dword,
        mandatory_policy: Dword,
        p_label_sid: *mut c_void,
    ) -> Bool;
    pub(super) fn SetSecurityDescriptorDacl(
        p_security_descriptor: *mut c_void,
        b_dacl_present: Bool,
        p_dacl: *mut c_void,
        b_dacl_defaulted: Bool,
    ) -> Bool;
    pub(super) fn SetSecurityDescriptorOwner(
        p_security_descriptor: *mut c_void,
        p_owner: *mut c_void,
        b_owner_defaulted: Bool,
    ) -> Bool;
    pub(super) fn SetSecurityDescriptorGroup(
        p_security_descriptor: *mut c_void,
        p_group: *mut c_void,
        b_group_defaulted: Bool,
    ) -> Bool;
    pub(super) fn MakeSelfRelativeSD(
        p_absolute_security_descriptor: *const c_void,
        p_self_relative_security_descriptor: *mut c_void,
        lpdw_buffer_length: *mut Dword,
    ) -> Bool;
    pub(super) fn GetSecurityInfo(
        handle: Handle,
        object_type: Dword,
        security_info: Dword,
        ppsid_owner: *mut *mut c_void,
        ppsid_group: *mut *mut c_void,
        pp_dacl: *mut *mut c_void,
        pp_sacl: *mut *mut c_void,
        pp_security_descriptor: *mut *mut c_void,
    ) -> Dword;
    pub(super) fn SetSecurityInfo(
        handle: Handle,
        object_type: Dword,
        security_info: Dword,
        psid_owner: *mut c_void,
        psid_group: *mut c_void,
        p_dacl: *mut c_void,
        p_sacl: *mut c_void,
    ) -> Dword;
    pub(super) fn OpenSCManagerW(
        lp_machine_name: Lpcwstr,
        lp_database_name: Lpcwstr,
        dw_desired_access: Dword,
    ) -> Handle;
    pub(super) fn OpenServiceW(
        h_sc_manager: Handle,
        lp_service_name: Lpcwstr,
        dw_desired_access: Dword,
    ) -> Handle;
    pub(super) fn QueryServiceStatus(h_service: Handle, lp_service_status: *mut ServiceStatus)
        -> Bool;
    pub(super) fn QueryServiceConfigW(
        h_service: Handle,
        lp_service_config: *mut QueryServiceConfigW,
        cb_buf_size: Dword,
        pcb_bytes_needed: *mut Dword,
    ) -> Bool;
    pub(super) fn CloseServiceHandle(h_sc_object: Handle) -> Bool;
    pub(super) fn CredReadW(
        target_name: Lpcwstr,
        cred_type: Dword,
        flags: Dword,
        credential: *mut *mut c_void,
    ) -> Bool;
    pub(super) fn CredWriteW(credential: *const CredentialW, flags: Dword) -> Bool;
    pub(super) fn CredDeleteW(target_name: Lpcwstr, cred_type: Dword, flags: Dword) -> Bool;
    pub(super) fn CredFree(buffer: *mut c_void);
}

#[link(name = "shell32")]
extern "system" {
    pub(super) fn ShellExecuteExW(p_exec_info: *mut ShellExecuteInfoW) -> Bool;
    pub(super) fn SHGetKnownFolderPath(
        rfid: *const Guid,
        dw_flags: Dword,
        h_token: Handle,
        ppsz_path: *mut Lpwstr,
    ) -> i32;
}

#[link(name = "ole32")]
extern "system" {
    pub(super) fn CoTaskMemFree(pv: *mut c_void);
}

#[link(name = "kernel32")]
extern "system" {
    pub(super) fn GetCurrentProcess() -> Handle;
    pub(super) fn GetStdHandle(n_std_handle: Dword) -> Handle;
    pub(super) fn SetHandleInformation(h_object: Handle, dw_mask: Dword, dw_flags: Dword) -> Bool;
    pub(super) fn GetSystemDirectoryW(lp_buffer: Lpwstr, u_size: Dword) -> Dword;
    pub(super) fn CreateFileW(
        lp_file_name: Lpcwstr,
        dw_desired_access: Dword,
        dw_share_mode: Dword,
        lp_security_attributes: *const c_void,
        dw_creation_disposition: Dword,
        dw_flags_and_attributes: Dword,
        h_template_file: Handle,
    ) -> Handle;
    pub(super) fn GetFileInformationByHandle(
        h_file: Handle,
        lp_file_information: *mut ByHandleFileInformation,
    ) -> Bool;
    pub(super) fn CreateJobObjectW(lp_job_attributes: *const c_void, lp_name: Lpcwstr) -> Handle;
    pub(super) fn SetInformationJobObject(
        h_job: Handle,
        job_object_information_class: Dword,
        lp_job_object_information: *const c_void,
        cb_job_object_information_length: Dword,
    ) -> Bool;
    pub(super) fn AssignProcessToJobObject(h_job: Handle, h_process: Handle) -> Bool;
    pub(super) fn ResumeThread(h_thread: Handle) -> Dword;
    pub(super) fn TerminateProcess(h_process: Handle, u_exit_code: Dword) -> Bool;
    pub(super) fn WaitForSingleObject(h_handle: Handle, dw_milliseconds: Dword) -> Dword;
    pub(super) fn GetExitCodeProcess(h_process: Handle, lp_exit_code: *mut Dword) -> Bool;
    pub(super) fn CloseHandle(h_object: Handle) -> Bool;
    pub(super) fn LocalFree(h_mem: *mut c_void) -> *mut c_void;
    pub(super) fn GetLastError() -> Dword;
}

#[link(name = "netapi32")]
extern "system" {
    pub(super) fn NetUserGetInfo(
        servername: Lpcwstr,
        username: Lpcwstr,
        level: Dword,
        bufptr: *mut *mut u8,
    ) -> Dword;
    pub(super) fn NetUserGetLocalGroups(
        servername: Lpcwstr,
        username: Lpcwstr,
        level: Dword,
        flags: Dword,
        bufptr: *mut *mut u8,
        prefmaxlen: Dword,
        entriesread: *mut Dword,
        totalentries: *mut Dword,
    ) -> Dword;
    pub(super) fn NetUserAdd(
        servername: Lpcwstr,
        level: Dword,
        buf: *const u8,
        parm_err: *mut Dword,
    ) -> Dword;
    pub(super) fn NetUserSetInfo(
        servername: Lpcwstr,
        username: Lpcwstr,
        level: Dword,
        buf: *const u8,
        parm_err: *mut Dword,
    ) -> Dword;
    pub(super) fn NetUserDel(servername: Lpcwstr, username: Lpcwstr) -> Dword;
    pub(super) fn NetApiBufferFree(buffer: *mut c_void) -> Dword;
}

#[link(name = "bcrypt")]
extern "system" {
    pub(super) fn BCryptGenRandom(
        h_algorithm: Handle,
        pb_buffer: *mut u8,
        cb_buffer: Dword,
        dw_flags: Dword,
    ) -> i32;
}

#[link(name = "fwpuclnt")]
extern "system" {
    pub(super) fn FwpmEngineOpen0(
        server_name: Lpcwstr,
        authn_service: Dword,
        auth_identity: *const c_void,
        session: *const c_void,
        engine_handle: *mut Handle,
    ) -> Dword;
    pub(super) fn FwpmEngineClose0(engine_handle: Handle) -> Dword;
    pub(super) fn FwpmTransactionBegin0(engine_handle: Handle, flags: Dword) -> Dword;
    pub(super) fn FwpmTransactionCommit0(engine_handle: Handle) -> Dword;
    pub(super) fn FwpmTransactionAbort0(engine_handle: Handle) -> Dword;
    pub(super) fn FwpmSubLayerGetByKey0(
        engine_handle: Handle,
        key: *const Guid,
        sub_layer: *mut *mut FwpmSublayer0,
    ) -> Dword;
    pub(super) fn FwpmSubLayerAdd0(
        engine_handle: Handle,
        sub_layer: *const FwpmSublayer0,
        sd: *const c_void,
    ) -> Dword;
    pub(super) fn FwpmSubLayerDeleteByKey0(engine_handle: Handle, key: *const Guid) -> Dword;
    pub(super) fn FwpmFilterGetByKey0(
        engine_handle: Handle,
        key: *const Guid,
        filter: *mut *mut FwpmFilter0,
    ) -> Dword;
    pub(super) fn FwpmFilterAdd0(
        engine_handle: Handle,
        filter: *const FwpmFilter0,
        sd: *const c_void,
        id: *mut u64,
    ) -> Dword;
    pub(super) fn FwpmFilterDeleteByKey0(engine_handle: Handle, key: *const Guid) -> Dword;
    pub(super) fn FwpmFreeMemory0(p: *mut *mut c_void);
}

#[link(name = "userenv")]
extern "system" {
    pub(super) fn CreateEnvironmentBlock(
        lp_environment: *mut *mut c_void,
        h_token: Handle,
        b_inherit: Bool,
    ) -> Bool;
    pub(super) fn DestroyEnvironmentBlock(lp_environment: *mut c_void) -> Bool;
    pub(super) fn GetUserProfileDirectoryW(
        h_token: Handle,
        lp_profile_dir: Lpwstr,
        lpcch_size: *mut Dword,
    ) -> Bool;
}

pub(super) struct OwnedHandle(pub Handle);

impl Drop for OwnedHandle {
    fn drop(&mut self) {
        if !self.0.is_null() && self.0 != INVALID_HANDLE_VALUE {
            unsafe {
                CloseHandle(self.0);
            }
        }
    }
}

pub(super) struct OwnedLocalAlloc(pub *mut c_void);

impl Drop for OwnedLocalAlloc {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                LocalFree(self.0);
            }
        }
    }
}

pub(super) struct ImpersonationGuard;

impl Drop for ImpersonationGuard {
    fn drop(&mut self) {
        unsafe {
            let _ = RevertToSelf();
        }
    }
}

pub(super) struct OwnedSid {
    pub buf: Vec<u64>,
    pub byte_len: Dword,
}

impl OwnedSid {
    pub fn as_ptr(&self) -> *mut c_void {
        self.buf.as_ptr() as *mut c_void
    }
}

pub(super) fn zeroize_u16(buf: &mut [u16]) {
    for slot in buf.iter_mut() {
        unsafe {
            ptr::write_volatile(slot, 0);
        }
    }
}

pub(super) fn zeroize_u8(buf: &mut [u8]) {
    for slot in buf.iter_mut() {
        unsafe {
            ptr::write_volatile(slot, 0);
        }
    }
}

pub(super) fn to_wide_null(s: &str) -> Vec<u16> {
    OsStr::new(s)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

pub(super) unsafe fn wide_ptr_to_string(ptr: Lpcwstr) -> String {
    if ptr.is_null() {
        return String::new();
    }
    let mut len = 0usize;
    while *ptr.add(len) != 0 {
        len += 1;
    }
    String::from_utf16_lossy(std::slice::from_raw_parts(ptr, len))
}

pub(super) fn parse_guid_struct(guid: &str) -> Result<Guid, BackendError> {
    validate_guid(guid).map_err(BackendError::validation)?;
    let hex: String = guid.chars().filter(|&c| c != '-').collect();
    let data1 = u32::from_str_radix(&hex[0..8], 16)
        .map_err(|e| BackendError::validation(format!("Invalid GUID data1: {e}")))?;
    let data2 = u16::from_str_radix(&hex[8..12], 16)
        .map_err(|e| BackendError::validation(format!("Invalid GUID data2: {e}")))?;
    let data3 = u16::from_str_radix(&hex[12..16], 16)
        .map_err(|e| BackendError::validation(format!("Invalid GUID data3: {e}")))?;
    let mut data4 = [0u8; 8];
    for i in 0..8 {
        data4[i] = u8::from_str_radix(&hex[16 + i * 2..18 + i * 2], 16)
            .map_err(|e| BackendError::validation(format!("Invalid GUID data4: {e}")))?;
    }
    Ok(Guid {
        data1,
        data2,
        data3,
        data4,
    })
}

pub(super) fn derived_filter_guid(sublayer: &Guid, tag: u8) -> Guid {
    let mut g = *sublayer;
    g.data4[7] = g.data4[7].wrapping_add(tag);
    g.data4[6] ^= tag.wrapping_mul(0x5A);
    g
}
