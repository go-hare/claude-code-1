use super::*;
use crate::protocol::DeniesRequest;
use crate::security::{EXIT_RUNTIME_ERROR, EXIT_VALIDATION, EXIT_WFP_ERROR};
use std::collections::BTreeMap;
use std::sync::Mutex;

static ENV_LOCK: Mutex<()> = Mutex::new(());

#[test]
fn non_windows_default_reports_absent_and_none_tier() {
    let _guard = ENV_LOCK.lock().unwrap();
    std::env::remove_var("SRT_WIN_TEST_STATE_DIR");

    let status = cmd_status(&StatusOptions::default()).unwrap();
    assert!(!status.user.provisioned);
    assert_eq!(status.wfp.state, "absent");

    let probe = cmd_probe_mxc().unwrap();
    assert_eq!(probe.tier, "none");
    assert!(probe
        .error
        .as_deref()
        .unwrap()
        .contains("requires native Windows"));
}

#[test]
fn non_windows_test_state_full_lifecycle() {
    let _guard = ENV_LOCK.lock().unwrap();
    let tmp = std::env::temp_dir().join(format!("srt-win-rust-unit-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&tmp);
    std::env::set_var("SRT_WIN_TEST_STATE_DIR", &tmp);

    let initial = cmd_status(&StatusOptions::default()).unwrap();
    assert!(!initial.user.provisioned);
    assert_eq!(initial.wfp.state, "absent");

    let installed = cmd_install(&InstallOptions::default()).unwrap();
    assert!(installed.user.provisioned);
    assert!(installed.user.cred_present);
    assert_eq!(installed.wfp.state, "installed");
    assert_eq!(installed.wfp.proxy_port_range, Some([60080, 60089]));

    // R3-P2-1: status with mismatched --sublayer-guid reports absent WFP
    let mismatched = cmd_status(&StatusOptions {
        sublayer_guid: Some("11111111-2222-3333-4444-555555555555".to_string()),
    })
    .unwrap();
    assert_eq!(mismatched.wfp.state, "absent");

    let verified = cmd_wfp_verify(&WfpVerifyOptions::default()).unwrap();
    assert_eq!(verified.egress_probe, "blocked");
    assert!(verified.write_restricted_token);

    let sandbox_sid = "S-1-5-21-3623811015-3361044348-30300820-2002".to_string();

    // P0-2: Self-SID refusal in cmd_denies and cmd_profile_forget
    let real_sid = installed.user.real_user_sid.clone().unwrap();
    let self_deny_err = cmd_denies(&DeniesRequest {
        deny_read: vec![r"C:\secret\ssh".to_string()],
        deny_write: vec![],
        allow_write: vec![],
        sid: Some(real_sid.clone()),
        deadline_ms: None,
    })
    .unwrap_err();
    assert_eq!(self_deny_err.exit_code, EXIT_VALIDATION);

    let self_forget_err = cmd_profile_forget(&ProfileForgetOptions {
        sid: Some(real_sid),
    })
    .unwrap_err();
    assert_eq!(self_forget_err.exit_code, EXIT_VALIDATION);

    let first_denies = cmd_denies(&DeniesRequest {
        deny_read: vec![r"C:\secret\ssh".to_string()],
        deny_write: vec![r"C:\sys".to_string()],
        allow_write: vec![r"C:\sys\allowed".to_string()],
        sid: Some(sandbox_sid.clone()),
        deadline_ms: Some(5000),
    })
    .unwrap();
    assert_eq!(first_denies.planted, 2);
    assert_eq!(first_denies.in_place, 0);
    assert_eq!(first_denies.laid, 1);
    assert_eq!(first_denies.pushed_down, 1);
    assert_eq!(first_denies.handed_back, 0);

    // R3-P0-3: deadline_ms=0 expires mid-loop and must preserve ALL previous denies (handed_back == 0)
    let expired_denies = cmd_denies(&DeniesRequest {
        deny_read: vec![r"C:\new\path".to_string()],
        deny_write: vec![],
        allow_write: vec![],
        sid: Some(sandbox_sid.clone()),
        deadline_ms: Some(0),
    })
    .unwrap();
    assert_eq!(expired_denies.handed_back, 0);
    assert_eq!(expired_denies.extras_skipped, 1);

    // E5-P1-3: deadline_ms=0 skipping a deny target INSIDE allow_write must fail closed
    let unguarded_deadline_err = cmd_denies(&DeniesRequest {
        deny_read: vec![],
        deny_write: vec![r"C:\work\.git\config".to_string()],
        allow_write: vec![r"C:\work".to_string()],
        sid: Some(sandbox_sid.clone()),
        deadline_ms: Some(0),
    })
    .unwrap_err();
    assert_eq!(unguarded_deadline_err.exit_code, EXIT_RUNTIME_ERROR);
    assert!(unguarded_deadline_err.message.contains("Deadline expired"));

    // R3-P1-5: case-insensitive path key match (uppercase C:\SECRET\SSH matches c:\secret\ssh)
    let second_denies = cmd_denies(&DeniesRequest {
        deny_read: vec![r"C:\SECRET\SSH".to_string()],
        deny_write: vec![],
        allow_write: vec![],
        sid: Some(sandbox_sid.clone()),
        deadline_ms: None,
    })
    .unwrap();
    assert_eq!(second_denies.in_place, 1);
    assert_eq!(second_denies.stands, 1);
    assert_eq!(second_denies.handed_back, 1);

    let forget = cmd_profile_forget(&ProfileForgetOptions {
        sid: Some(sandbox_sid),
    })
    .unwrap();
    assert!(forget.cleared);
    assert!(!forget.deferred);

    let probe = cmd_probe_mxc().unwrap();
    assert_eq!(probe.tier, "job-restricted");
    assert!(probe.probes.ui_capabilities.can_block_clipboard_read);

    // S2: --no-allow-loopback fails closed when persisted WFP has allow_loopback=true
    let loopback_conflict = cmd_run(&RunOptions {
        program: "/bin/sh".to_string(),
        args: vec!["-c".to_string(), "echo no".to_string()],
        cwd: None,
        proxy_port: None,
        http_proxy: None,
        https_proxy: None,
        sublayer_guid: None,
        no_net: false,
        extra_env: vec![],
        allow_loopback: false,
        block_clipboard_read: true,
        block_clipboard_write: true,
        block_input_injection: true,
    })
    .unwrap_err();
    assert_eq!(loopback_conflict.exit_code, EXIT_WFP_ERROR);

    let uninstalled = cmd_uninstall(&UninstallOptions::default()).unwrap();
    assert!(!uninstalled.user.provisioned);
    assert_eq!(uninstalled.wfp.state, "absent");

    std::env::remove_var("SRT_WIN_TEST_STATE_DIR");
    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn enforces_self_sid_refusal_and_security_helpers() {
    let user_sid = "S-1-5-21-100-200-300-1001";
    let sandbox_sid = "S-1-5-21-100-200-300-1002";
    assert!(ensure_not_current_user_sid(user_sid, Some(user_sid)).is_err());
    assert!(ensure_not_current_user_sid(sandbox_sid, Some(user_sid)).is_ok());

    // S1: Existing account ownership verification rejects admins, privileged groups, wrong comments/flags
    let good_flags = UF_PASSWD_CANT_CHANGE_FLAG | UF_DONT_EXPIRE_PASSWD_FLAG;
    assert!(validate_existing_sandbox_account_metadata(
        "claude_srt",
        USER_PRIV_USER_LEVEL,
        good_flags,
        SANDBOX_ACCOUNT_COMMENT,
        false,
    )
    .is_ok());
    assert!(validate_existing_sandbox_account_metadata(
        "claude_srt",
        2, // USER_PRIV_ADMIN
        good_flags,
        SANDBOX_ACCOUNT_COMMENT,
        false,
    )
    .is_err());
    assert!(validate_existing_sandbox_account_metadata(
        "claude_srt",
        USER_PRIV_USER_LEVEL,
        good_flags,
        SANDBOX_ACCOUNT_COMMENT,
        true, // privileged local group member
    )
    .is_err());
    assert!(validate_existing_sandbox_account_metadata(
        "alice",
        USER_PRIV_USER_LEVEL,
        good_flags,
        "Regular interactive user",
        false,
    )
    .is_err());
    assert!(validate_existing_sandbox_account_metadata(
        "claude_srt",
        USER_PRIV_USER_LEVEL,
        0,
        SANDBOX_ACCOUNT_COMMENT,
        false,
    )
    .is_err());

    // S2: CannotRead WFP persisted sublayer GUID check & loopback policy conflict check
    assert!(verify_persisted_wfp_for_cannot_read(
        Some("c8d1f2a4-5e7b-4a9c-8d12-3f6a9b0c1e2f"),
        "C8D1F2A4-5E7B-4A9C-8D12-3F6A9B0C1E2F",
    )
    .is_ok());
    assert_eq!(
        verify_persisted_wfp_for_cannot_read(None, "c8d1f2a4-5e7b-4a9c-8d12-3f6a9b0c1e2f")
            .unwrap_err()
            .exit_code,
        EXIT_WFP_ERROR
    );
    assert_eq!(
        verify_persisted_wfp_for_cannot_read(
            Some("11111111-2222-3333-4444-555555555555"),
            "c8d1f2a4-5e7b-4a9c-8d12-3f6a9b0c1e2f",
        )
        .unwrap_err()
        .exit_code,
        EXIT_WFP_ERROR
    );
    assert!(enforce_loopback_policy_match(true, true).is_ok());
    assert!(enforce_loopback_policy_match(false, false).is_ok());
    assert!(enforce_loopback_policy_match(true, false).is_ok());
    assert_eq!(
        enforce_loopback_policy_match(false, true)
            .unwrap_err()
            .exit_code,
        EXIT_WFP_ERROR
    );

    assert_eq!(
        cred_target_name("claude_srt"),
        "ClaudeSandboxRuntime/claude_srt"
    );
    assert_eq!(CANONICAL_STATE_DIR_NAME, "sandbox-runtime");
    assert_eq!(
        icacls_perm_arg("*S-1-5-21-1-2-3-1002", "R", true),
        "*S-1-5-21-1-2-3-1002:(OI)(CI)R"
    );
    assert_eq!(
        icacls_perm_arg("*S-1-5-21-1-2-3-1002", "R", false),
        "*S-1-5-21-1-2-3-1002:R"
    );
    // P1-E1(b): deny_write uses granular write-only rights (without `(W)` / SYNCHRONIZE)
    assert_eq!(DENY_WRITE_PERM, "(WD,AD,WEA,WA,DE,DC,WDAC,WO)");
    assert_eq!(
        icacls_perm_arg("*S-1-5-21-1-2-3-1002", DENY_WRITE_PERM, true),
        "*S-1-5-21-1-2-3-1002:(OI)(CI)(WD,AD,WEA,WA,DE,DC,WDAC,WO)"
    );
    assert_eq!(
        icacls_perm_arg("*S-1-5-21-1-2-3-1002", DENY_WRITE_PERM, false),
        "*S-1-5-21-1-2-3-1002:(WD,AD,WEA,WA,DE,DC,WDAC,WO)"
    );
    // P1-E1(a): Low/Medium integrity level labels for allow_write directories & files
    assert_eq!(icacls_integrity_label_arg("Low", true), "(OI)(CI)Low");
    assert_eq!(icacls_integrity_label_arg("Low", false), "Low");
    assert_eq!(icacls_integrity_label_arg("Medium", true), "(OI)(CI)Medium");
    assert_eq!(icacls_integrity_label_arg("Medium", false), "Medium");

    // R3-P0-2: allow_write containment matching (case-insensitive, segment-boundary aware)
    let roots = vec![r"C:\Users\Alice\Work".to_string()];
    assert_eq!(
        find_matching_allow_write_root(r"c:\users\alice\work\.git\config", &roots),
        Some(r"C:\Users\Alice\Work")
    );
    assert_eq!(
        find_matching_allow_write_root(r"C:\Users\Alice\Work2\file.txt", &roots),
        None
    );

    // R3-P0-3 & H1: state dir ACL hardening args (root dir read-only RX for real user; denies subdir Modify M)
    let acl_args =
        build_state_dir_icacls_args(r"C:\ProgramData\sandbox-runtime", Some(user_sid));
    assert!(acl_args.contains(&"/inheritance:r".to_string()));
    assert!(acl_args.contains(&"*S-1-5-18:(OI)(CI)F".to_string()));
    assert!(acl_args.contains(&"*S-1-5-32-544:(OI)(CI)F".to_string()));
    assert!(acl_args.contains(&format!("*{user_sid}:(OI)(CI)RX")));
    assert!(!acl_args.contains(&format!("*{user_sid}:(OI)(CI)F")));
    let denies_acl_args = build_denies_subdir_icacls_args(
        r"C:\ProgramData\sandbox-runtime\denies",
        Some(user_sid),
    );
    assert!(denies_acl_args.contains(&format!("*{user_sid}:(OI)(CI)M")));
    assert!(!denies_acl_args.contains(&format!("*{user_sid}:(OI)(CI)F")));
    let bad_acl_args =
        build_state_dir_icacls_args(r"C:\ProgramData\sandbox-runtime", Some("S-1-5-18"));
    assert_eq!(bad_acl_args.len(), 6);

    // H1: Atomic IL restore guards — ONLY Low (0x1000) may be raised to Medium; NEVER downgrade High/System
    assert_eq!(parse_mandatory_label_sid_rid("S-1-16-4096"), Some(0x1000));
    assert_eq!(parse_mandatory_label_sid_rid("S-1-16-8192"), Some(0x2000));
    assert_eq!(parse_mandatory_label_sid_rid("S-1-16-12288"), Some(0x3000));
    assert_eq!(parse_mandatory_label_sid_rid("S-1-16-16384"), Some(0x4000));
    assert_eq!(parse_mandatory_label_sid_rid("S-1-5-18"), None);
    assert!(is_integrity_level_eligible_for_medium_restore(Some(0x1000)));
    assert!(!is_integrity_level_eligible_for_medium_restore(None));
    assert!(!is_integrity_level_eligible_for_medium_restore(Some(0x0000)));
    assert!(!is_integrity_level_eligible_for_medium_restore(Some(0x2000)));
    assert!(!is_integrity_level_eligible_for_medium_restore(Some(0x3000)));
    assert!(!is_integrity_level_eligible_for_medium_restore(Some(0x4000)));
    assert!(is_privileged_owner_sid("S-1-5-18"));
    assert!(is_privileged_owner_sid("S-1-5-32-544"));
    assert!(is_privileged_owner_sid("S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464"));
    assert!(!is_privileged_owner_sid(user_sid));
    assert!(is_trusted_state_dir_owner_sid("S-1-5-18"));
    assert!(is_trusted_state_dir_owner_sid("S-1-5-32-544"));
    assert!(!is_trusted_state_dir_owner_sid(user_sid));
    assert!(is_protected_system_path_for_il_restore(r"C:\"));
    assert!(is_protected_system_path_for_il_restore(r"C:\Windows\System32\cmd.exe"));
    assert!(is_protected_system_path_for_il_restore(r"C:\Program Files\App\bin.exe"));
    assert!(is_protected_system_path_for_il_restore(r"C:\ProgramData\sandbox-runtime\wfp-config.json"));
    assert!(!is_protected_system_path_for_il_restore(r"C:\Users\Alice\project"));

    // M5: INHERIT_ONLY_ACE must NEVER count as denying the directory itself
    assert!(!deny_ace_applies_to_target(
        WIN_OBJECT_INHERIT_ACE_FLAG | WIN_CONTAINER_INHERIT_ACE_FLAG | WIN_INHERIT_ONLY_ACE_FLAG,
        true
    ));
    assert!(!deny_ace_applies_to_target(WIN_INHERIT_ONLY_ACE_FLAG, false));
    assert!(deny_ace_applies_to_target(
        WIN_OBJECT_INHERIT_ACE_FLAG | WIN_CONTAINER_INHERIT_ACE_FLAG,
        true
    ));
    assert!(!deny_ace_applies_to_target(WIN_OBJECT_INHERIT_ACE_FLAG, true));
    assert!(deny_ace_applies_to_target(0, false));

    // R1-H2: Owner SID eligibility for Low-IL lowering and Low->Medium restoration
    assert!(is_owner_sid_eligible_for_low_il(user_sid, Some(user_sid)));
    assert!(!is_owner_sid_eligible_for_low_il(user_sid, None));
    assert!(!is_owner_sid_eligible_for_low_il(
        "S-1-5-21-100-200-300-1002",
        Some(user_sid)
    ));
    assert!(!is_owner_sid_eligible_for_low_il(
        "S-1-5-32-544",
        Some("S-1-5-32-544")
    ));
    assert!(!is_owner_sid_eligible_for_low_il(
        "S-1-5-18",
        Some(user_sid)
    ));

    // R1-C2: Narrow TCP-only proxy-range WFP filters (3 & 4) stay installed unless `--no-net`
    // is explicitly passed to `install`. Per-command `--no-net` is decoupled from demanding
    // proxy-range filter uninstall on normal proxy-installed machines, while an explicit
    // `--no-net` install fails closed if loopback or proxy-range permit filters remain active.
    assert!(should_install_proxy_loopback_filters(false, false, false));
    assert!(!should_install_proxy_loopback_filters(true, true, true));
    assert!(!should_install_proxy_loopback_filters(false, true, false));
    assert!(should_install_proxy_loopback_filters(false, false, true));
    assert!(should_install_proxy_loopback_filters(true, false, false));
    assert!(enforce_no_net_wfp_policy(true, false, true).is_err());
    assert!(enforce_no_net_wfp_policy(true, true, false).is_err());
    assert!(enforce_no_net_wfp_policy(true, false, false).is_ok());
    assert!(enforce_no_net_wfp_policy(false, false, true).is_ok());
    assert!(enforce_no_net_wfp_policy(false, true, true).is_ok());

    // S3: Tracked ACL map + schema_version 4 + file identity & live ACE verification
    let legacy_arr =
        parse_tracked_denies_file(r#"["R:C:\\Users\\Alice\\.ssh","W:C:\\Work\\.env"]"#);
    assert_eq!(legacy_arr.schema_version, 1);
    assert!(should_reapply_tracked_deny(
        legacy_arr.schema_version,
        r"W:c:\work\.env",
        &legacy_arr.entries,
        &legacy_arr.identities,
        Some("11112222:00000000:00000001"),
        true,
    ));
    let legacy_obj = parse_tracked_denies_file(r#"{"W:c:\\work\\.env":"C:\\Work\\.env"}"#);
    assert_eq!(legacy_obj.schema_version, 1);
    assert!(should_reapply_tracked_deny(
        legacy_obj.schema_version,
        r"W:c:\work\.env",
        &legacy_obj.entries,
        &legacy_obj.identities,
        Some("11112222:00000000:00000001"),
        true,
    ));

    let legacy = parse_tracked_acl_map(r#"["R:C:\\Users\\Alice\\.ssh","W:C:\\Work\\.env"]"#);
    assert_eq!(
        legacy.get(r"R:c:\users\alice\.ssh").map(String::as_str),
        Some(r"C:\Users\Alice\.ssh")
    );
    let mut ids = BTreeMap::new();
    ids.insert(
        r"W:c:\work\.env".to_string(),
        "deadbeef:00000000:00000042".to_string(),
    );
    let serialized = serialize_tracked_denies_file(DENIES_SCHEMA_VERSION, &legacy, &ids);
    assert!(serialized.contains(r#""schema_version":4"#));
    let parsed_v4 = parse_tracked_denies_file(&serialized);
    assert_eq!(parsed_v4.schema_version, DENIES_SCHEMA_VERSION);
    assert_eq!(parsed_v4.entries, legacy);
    assert_eq!(parsed_v4.identities, ids);

    // Same file identity AND live deny ACE present -> skip re-apply
    assert!(!should_reapply_tracked_deny(
        parsed_v4.schema_version,
        r"W:c:\work\.env",
        &parsed_v4.entries,
        &parsed_v4.identities,
        Some("deadbeef:00000000:00000042"),
        true,
    ));
    // S3: File replaced via atomic rename (file index changed!) -> MUST re-apply
    assert!(should_reapply_tracked_deny(
        parsed_v4.schema_version,
        r"W:c:\work\.env",
        &parsed_v4.entries,
        &parsed_v4.identities,
        Some("deadbeef:00000000:00000099"),
        true,
    ));
    // S3: Same file identity, but deny ACE was stripped externally -> MUST re-apply
    assert!(should_reapply_tracked_deny(
        parsed_v4.schema_version,
        r"W:c:\work\.env",
        &parsed_v4.entries,
        &parsed_v4.identities,
        Some("deadbeef:00000000:00000042"),
        false,
    ));
    // S3: Missing stored identity -> MUST re-apply
    assert!(should_reapply_tracked_deny(
        parsed_v4.schema_version,
        r"R:c:\users\alice\.ssh",
        &parsed_v4.entries,
        &parsed_v4.identities,
        Some("deadbeef:00000000:00000010"),
        true,
    ));
    // Upgrading from schema_version 3 forces re-application
    assert!(should_reapply_tracked_deny(
        3,
        r"W:c:\work\.env",
        &parsed_v4.entries,
        &parsed_v4.identities,
        Some("deadbeef:00000000:00000042"),
        true,
    ));

    // E5-P0-2: self-reexec --apply-restricted-token argv & validation
    let reexec = build_self_reexec_restricted_token_args(
        "powershell.exe",
        &[
            "-NoProfile".to_string(),
            "-Command".to_string(),
            "echo ok".to_string(),
        ],
        Some(r"C:\Users\Alice\Work"),
    );
    assert_eq!(
        reexec,
        vec![
            "--apply-restricted-token",
            "--cwd",
            r"C:\Users\Alice\Work",
            "--",
            "powershell.exe",
            "-NoProfile",
            "-Command",
            "echo ok",
        ]
    );
    assert!(validate_apply_restricted_token_options(&ApplyRestrictedTokenOptions {
        program: r"C:\temp\payload.bat".to_string(),
        args: vec![],
        cwd: None,
    })
    .is_err());
    assert!(validate_apply_restricted_token_options(&ApplyRestrictedTokenOptions {
        program: "powershell.exe".to_string(),
        args: vec!["-Command".to_string(), "echo ok".to_string()],
        cwd: Some(r"C:\Users\Alice\Work".to_string()),
    })
    .is_ok());

    // R3-P2-2: WSAEACCES (10013) -> "blocked", timeout/unreachable -> "not-run"
    assert_eq!(classify_wfp_connect_error(Some(WSAEACCES)), "blocked");
    assert_eq!(classify_wfp_connect_error(Some(10060)), "not-run");
    assert_eq!(classify_wfp_connect_error(None), "not-run");

    assert!(is_sensitive_env_var("ANTHROPIC_API_KEY"));
    assert!(is_sensitive_env_var("SRT_WIN_SANDBOX_PASSWORD"));
    assert!(is_sensitive_env_var("CLAUDE_CODE_OAUTH_TOKEN"));
    assert!(is_sensitive_env_var("AWS_SECRET_ACCESS_KEY"));
    assert!(!is_sensitive_env_var("PATH"));
    assert!(!is_sensitive_env_var("SYSTEMROOT"));

    // R3-P1-4: fallback env drops TEMP/TMP and keeps CA/proxy allowlist
    let filtered = filter_safe_fallback_env(vec![
        ("PATH".to_string(), r"C:\Windows\System32".to_string()),
        (
            "TEMP".to_string(),
            r"C:\Users\host\AppData\Local\Temp".to_string(),
        ),
        (
            "TMP".to_string(),
            r"C:\Users\host\AppData\Local\Temp".to_string(),
        ),
        (
            "NODE_EXTRA_CA_CERTS".to_string(),
            r"C:\ProgramData\sandbox-runtime\ca\cert.pem".to_string(),
        ),
        ("ANTHROPIC_API_KEY".to_string(), "sk-secret".to_string()),
        ("CUSTOM_UNSAFE".to_string(), "value".to_string()),
    ]);
    assert_eq!(
        filtered,
        vec![
            ("PATH".to_string(), r"C:\Windows\System32".to_string()),
            (
                "NODE_EXTRA_CA_CERTS".to_string(),
                r"C:\ProgramData\sandbox-runtime\ca\cert.pem".to_string()
            ),
        ]
    );
}

#[test]
fn validate_run_options_guards_batbadbut_cwd_and_proxy_urls() {
    let base = RunOptions {
        program: "cmd.exe".to_string(),
        args: vec!["/c".to_string(), "echo ok".to_string()],
        cwd: Some(r"  C:\Users\alice\work  ".to_string()),
        proxy_port: Some(60080),
        http_proxy: None,
        https_proxy: None,
        sublayer_guid: None,
        no_net: false,
        extra_env: vec![(
            "NODE_EXTRA_CA_CERTS".to_string(),
            r"C:\ProgramData\sandbox-runtime\ca\cert.pem".to_string(),
        )],
        allow_loopback: true,
        block_clipboard_read: true,
        block_clipboard_write: true,
        block_input_injection: true,
    };
    let validated = validate_run_options(&base).unwrap();
    assert_eq!(validated.cwd.as_deref(), Some(r"C:\Users\alice\work"));
    assert_eq!(
        validated.http_proxy.as_deref(),
        Some("http://127.0.0.1:60080")
    );

    let bat_opts = RunOptions {
        program: r"C:\temp\payload.bat".to_string(),
        ..base.clone()
    };
    assert!(validate_run_options(&bat_opts).is_err());

    let ads_opts = RunOptions {
        program: r"C:\temp\payload.bat::$DATA".to_string(),
        ..base.clone()
    };
    assert!(validate_run_options(&ads_opts).is_err());

    let crlf_opts = RunOptions {
        program: "cmd.exe\r\nevil".to_string(),
        ..base.clone()
    };
    assert!(validate_run_options(&crlf_opts).is_err());

    let cmd_opts = RunOptions {
        program: r"C:\temp\payload.CMD.. ".to_string(),
        ..base.clone()
    };
    assert!(validate_run_options(&cmd_opts).is_err());

    let bad_proxy = RunOptions {
        http_proxy: Some("socks5://127.0.0.1:1080".to_string()),
        ..base.clone()
    };
    assert!(validate_run_options(&bad_proxy).is_err());

    let bad_cwd = RunOptions {
        cwd: Some(r" \\.\PhysicalDrive0".to_string()),
        ..base
    };
    assert!(validate_run_options(&bad_cwd).is_err());
}

#[test]
fn windows_backend_invariants_s1_s2_s3_and_regressions() {
    let win_src = [
        include_str!("win_ffi.rs"),
        include_str!("win_account.rs"),
        include_str!("win_wfp.rs"),
        include_str!("win_acl.rs"),
        include_str!("win_process.rs"),
    ]
    .join("\n");

    // P0-1: cmd_uninstall must unwrap `.entries` from load_tracked_denies(&denies_file)
    assert!(win_src.contains("let tracked = loaded_denies.entries;"));
    // P1-E1(a) & H1: Low IL applied to allow_write roots; Medium IL restored atomically on handle (NEVER downgrading High/System)
    assert!(win_src.contains(r#"icacls_integrity_label_arg("Low", is_dir)"#));
    assert!(win_src.contains("restore_low_integrity_to_medium_atomic("));
    assert!(win_src.contains("take_and_verify_trusted_state_dir_owner("));
    assert!(win_src.contains("OWNER_SECURITY_INFORMATION"));
    assert!(win_src.contains("LABEL_SECURITY_INFORMATION"));
    assert!(win_src.contains("is_integrity_level_eligible_for_medium_restore"));
    // M5 / R1-C2 / R1-H2 / R1-M3: INHERIT_ONLY_ACE rejected, TCP-only proxy WFP filters,
    // no-net WFP policy, owner eligibility before Low-IL lowering, trusted realUserSid in
    // wfp-config.json, unconditional /remove:g on uninstall, and SeTakeOwnershipPrivilege.
    assert!(win_src.contains("deny_ace_applies_to_target(hdr.ace_flags, is_dir)"));
    assert!(win_src.contains("should_install_proxy_loopback_filters("));
    assert!(win_src.contains("enforce_no_net_wfp_policy("));
    assert!(win_src.contains("FWPM_CONDITION_IP_PROTOCOL"));
    assert!(win_src.contains("is_path_eligible_for_low_il("));
    assert!(win_src.contains("is_owner_sid_eligible_for_low_il("));
    assert!(win_src.contains("persisted_real_user_sid"));
    assert!(win_src.contains("SeTakeOwnershipPrivilege"));
    assert!(win_src.contains("LookupPrivilegeValueW"));
    assert!(win_src.contains("AdjustTokenPrivileges"));
    let main_src = include_str!("../main.rs");
    assert!(main_src.contains("if opts.no_net {\n        opts.allow_loopback = false;\n    }"));
    // L4: No redundant case-insensitive http_proxy/https_proxy overwrites in win_process.rs
    let win_process_src = include_str!("win_process.rs");
    assert!(!win_process_src.contains(r#"set_final_var("http_proxy""#));
    assert!(!win_process_src.contains(r#"set_final_var("https_proxy""#));
    // P1-E1(b): Granular write-only rights without SYNCHRONIZE
    assert_eq!(DENY_WRITE_PERM, "(WD,AD,WEA,WA,DE,DC,WDAC,WO)");
    // P1-E1(c): check_write_restricted_token_supported requests TOKEN_ADJUST_DEFAULT
    assert!(win_src.contains("TOKEN_DUPLICATE | TOKEN_QUERY | TOKEN_ADJUST_DEFAULT"));
    // P1-E2(a): reject_symlinks_and_reparse_points called before stale & uninstall icacls removals
    assert!(win_src.contains("if reject_symlinks_and_reparse_points(path_ref).is_err()"));
    assert!(win_src.contains("if reject_symlinks_and_reparse_points(old_path_ref).is_err()"));
    // P1-E2(b): paired deny failure removes key from next_tracked and fails closed
    assert!(win_src.contains("next_tracked.remove(&paired_key);"));
    assert!(win_src.contains("Unguarded deny target(s) after stale ACL cleanup:"));
    // P1-E2(c): deadline expiry fails closed on existing deny targets outside allow_write
    assert!(win_src.contains("Deadline expired before guarding existing denyRead target"));
    assert!(win_src.contains("Deadline expired before guarding existing denyWrite target"));

    // S1: Trusted Win32 System32 & ProgramData resolution + reparse rejection + account ownership verification
    assert!(win_src.contains("GetSystemDirectoryW"));
    assert!(win_src.contains("SHGetKnownFolderPath"));
    assert!(win_src.contains("verify_dir_handle_not_reparse"));
    assert!(win_src.contains("verify_existing_sandbox_account_ownership"));
    assert!(win_src.contains("NetUserGetLocalGroups"));
    assert!(win_src.contains("GetUserProfileDirectoryW"));

    // S2: WFP checked unconditionally in cmd_run (never gated behind `if !opts.no_net`), CannotRead verifies GUID, loopback policy enforced
    let cmd_run_src = win_src
        .split("pub fn cmd_run(")
        .nth(1)
        .expect("cmd_run must exist in win_process.rs");
    assert!(!cmd_run_src.contains("if !opts.no_net"));
    assert!(cmd_run_src.contains("verify_persisted_wfp_for_cannot_read"));
    assert!(cmd_run_src.contains("enforce_loopback_policy_match"));

    // S3: NTFS identity + live DACL verification, atomic SetSecurityInfo paired-deny swap, uninstall preserves failed denies
    assert!(win_src.contains("inspect_file_identity_and_deny_aces"));
    assert!(win_src.contains("replace_sandbox_deny_aces_atomic"));
    assert!(win_src.contains("SetSecurityInfo"));
    assert!(win_src.contains("remaining_tracked.is_empty()"));
}
