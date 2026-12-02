mod common;

pub use common::*;

#[cfg(windows)]
mod win_ffi;
#[cfg(windows)]
mod win_account;
#[cfg(windows)]
mod win_wfp;
#[cfg(windows)]
mod win_acl;
#[cfg(windows)]
mod win_process;

#[cfg(windows)]
pub use win_account::cmd_user_trust_ca;
#[cfg(windows)]
pub use win_acl::{cmd_acl_grant, cmd_acl_restore, cmd_acl_revoke, cmd_acl_stamp, cmd_denies};
#[cfg(windows)]
pub use win_process::{cmd_apply_restricted_token, cmd_exec, cmd_probe_mxc, cmd_run};
#[cfg(windows)]
pub use win_wfp::{
    cmd_install, cmd_profile_forget, cmd_status, cmd_uninstall, cmd_user_status, cmd_wfp_status,
    cmd_wfp_verify,
};

#[cfg(not(windows))]
mod non_windows;

#[cfg(not(windows))]
pub use non_windows::{
    cmd_acl_grant, cmd_acl_restore, cmd_acl_revoke, cmd_acl_stamp, cmd_apply_restricted_token,
    cmd_denies, cmd_exec, cmd_install, cmd_probe_mxc, cmd_profile_forget, cmd_run, cmd_status,
    cmd_uninstall, cmd_user_status, cmd_user_trust_ca, cmd_wfp_status, cmd_wfp_verify,
};

#[cfg(all(test, not(windows)))]
mod tests;
