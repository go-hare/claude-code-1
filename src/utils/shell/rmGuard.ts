/**
 * Official 2.1.347/2.1.348/2.1.357 POSIX `rm` stand-in guard.
 *
 * Places a lightweight POSIX `/bin/sh` wrapper named `rm` first on `PATH` for
 * Claude's shell commands so dangerous `rm` targets (filesystem root, home
 * folder, working folders, system directories, or the guard's own folder) are
 * refused even when invoked indirectly from scripts, subshells, or `xargs`.
 *
 * Synced verbatim from official 2.1.357 `rm-stand-in-c0006928.sh`
 * (`src/utils/shell/rm-stand-in.sh`).
 */

import { spawnSync } from 'child_process'
import { randomBytes } from 'crypto'
import { readFileSync } from 'fs'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'fs/promises'
import { homedir, tmpdir } from 'os'
import { dirname, join, resolve } from 'path'
import { fileURLToPath } from 'url'

export const RM_GUARD_PLACEHOLDERS = {
  words: '__RM_GUARD_WORDS__',
  outcome: '__RM_GUARD_OUTCOME__',
  refuse: '__RM_GUARD_REFUSE__',
  keep: '__RM_GUARD_KEEP__',
  own: '__RM_GUARD_OWN__',
} as const

export type RmGuardOutcome = 'refused' | 'refused_local' | 'observed'

export type RenderRmStandInOptions = {
  wordsPath: string
  outcome: RmGuardOutcome
  refuse: boolean
  keepPaths: readonly string[]
  ownDir: string
}

export type RmGuardStandInHandle = {
  dir: string
  scriptPath: string
  wordsPath: string
  cleanup: () => Promise<void>
}

export const RM_STAND_IN_EMBEDDED_TEMPLATE: string =
  '#!/bin/sh\n# Stand-in for rm, first on PATH for Claude\'s shell commands (src/utils/shell/rmGuard.ts).\n# Apart from shell builtins, the only program it runs is the next rm on PATH. It records fixed codes only, never a path or command text.\nset +euxv  # bash run as sh turns these on from an exported SHELLOPTS: -e would let a failed write stop rm, and -x and -v would print paths.\nset +f  # An exported noglob would hide a folder\'s entries.\nunset -f cd command echo kill printf shopt test  # bash run as sh takes exported functions.\n{ command unset -f \'[\' || command alias \'[=command [\'; } 2>/dev/null  # An older bash run as sh can\'t unset [, so the alias bypasses that function. ksh rejects both.\nwords=__RM_GUARD_WORDS__\noutcome=__RM_GUARD_OUTCOME__\nrefuse=__RM_GUARD_REFUSE__\nleft=__RM_GUARD_KEEP__\nchecked=0\nhome=\n# With $home set, only ranks 7 and 8 count, for the home folder, the folders above it and the system\'s folders directly inside /.\nif [ "$outcome" = refused_local ]; then home=$left; elif [ -n "$left" ]; then checked=1; fi\nown=__RM_GUARD_OWN__\nmany=20\nnewline=\'\n\'\n\nis_system_folder() {\n  case "$1" in\n    /|/bin|/boot|/dev|/etc|/lib|/lib32|/lib64|/libx32|/nix|/nix/store|/opt|/proc|/run|/sbin|/srv|/sys|/usr|/var|/var/lib) return 0;;\n    /usr/bin|/usr/sbin|/usr/lib|/usr/lib32|/usr/lib64|/usr/libexec|/usr/lib/x86_64-linux-gnu|/usr/lib/aarch64-linux-gnu) return 0;;\n    /usr/local|/usr/share|/usr/include) return 0;;\n  esac\n  # Shells, libc and the loader, by exact name, with or without /usr: other files in these folders can be the user\'s own.\n  case "${1#/usr}" in\n    /bin/sh|/bin/bash|/bin/dash) return 0;;\n    /lib/x86_64-linux-gnu/libc.so.6|/lib/aarch64-linux-gnu/libc.so.6|/lib64/libc.so.6) return 0;;\n    /lib/x86_64-linux-gnu/ld-linux-x86-64.so.2|/lib/aarch64-linux-gnu/ld-linux-aarch64.so.1) return 0;;\n    /lib64/ld-linux-x86-64.so.2|/lib64/ld-linux-aarch64.so.1|/lib/ld-linux-aarch64.so.1) return 0;;\n  esac\n  return 1\n}\n\n# With checked=1 the first path is the folder that the line started in, where a failed cd leaves rm. Once rm runs outside it, only the folders above it are kept, unless it holds .git.\nif [ "$checked" = 1 ]; then\n  start=${left%%"$newline"*}\n  up=.\n  while [ -d "$up" ] && [ ! "$up" -ef "$start" ] && [ ! "$up" -ef "$up/.." ]; do up=$up/..; done\n  [ "$up" -ef "$start" ] || [ -e "$start/.git" ] || left=${start%/*}${left#"$start"}\nfi\n\n# The paths to keep, one a line, each with the folders above it.\nkeep=$newline/$newline\nleft=$left$newline\n[ -z "$home" ] || left=$left/System/Volumes/Data$newline  # On macOS this holds the home folder too.\nwhile [ -n "$left" ]; do\n  k=${left%%"$newline"*}\n  left=${left#*"$newline"}\n  while :; do\n    case "$k" in /?*) ;; *) break;; esac\n    case "$keep" in *"$newline$k$newline"*) break;; esac\n    keep=$keep$k$newline\n    k=${k%/*}\n  done\ndone\n\n# A path in $keep, by -ef since another spelling can name the same folder, or, unless $home is set, a drive or what is at its top (MOUNTED_DRIVE_PATH_RE in BashTool/pathValidation.ts).\nis_kept() {\n  [ -n "$home" ] || case "$1" in\n    /mnt/[a-zA-Z]/[Uu][Ss][Ee][Rr][Ss]/*/*) ;;\n    /mnt/[a-zA-Z]/[Uu][Ss][Ee][Rr][Ss]/*) return 0;;  # A Windows home folder, from WSL.\n    /[Vv]olumes/*/*/*|/System/Volumes/*/*/*|/media/*/*/*/*|/run/media/*/*/*/*|/mnt/[a-zA-Z]/*/*) ;;\n    /[Vv]olumes/*|/System/Volumes|/System/Volumes/*|/media/*|/run/media|/run/media/*|/mnt/[a-zA-Z]/*) return 0;;\n    /mnt/*/*) ;;\n    /mnt/*) return 0;;\n  esac\n  [ -d "$1" ] && [ ! -L "$1" ] || return 1\n  left=${keep#"$newline"}\n  while [ -n "$left" ]; do\n    [ ! "$1" -ef "${left%%"$newline"*}" ] || return 0\n    left=${left#*"$newline"}\n  done\n  return 1\n}\n\n# Not every folder in /: a container\'s build script may make and remove its own, such as /build.\nis_system_top_folder() {\n  for top in Applications Library System Users Volumes private bin boot dev etc home lib lib32 lib64 libx32 media mnt nix opt root run sbin snap srv sys tmp usr var; do\n    [ ! "$1" -ef "/$top" ] || return 0\n  done\n  return 1\n}\n\ncounts() { [ -L "$1" ] || [ -d "$1" ] || [ -s "$1" ]; }\n\n# Whether the operands directly inside kept folder $1, $2 entries of which $3 are folders, cover what `*` or `*/` matches there.\n# Empty files do not count, as `rm -rf * >log` makes log after * is expanded. A lone folder counts only with its slash ($4).\ncovers_kept_folder() {\n  # A home folder may hold only the project, or be it. So with $home set, one entry never counts, and folders count only from two up and with a slash.\n  [ -z "$home" ] || set -- "$1" $(($2 > 1 ? $2 : 0)) $(($3 > 1 && $4 ? $3 : 0)) 0 "$5" 0\n  # And what `.*` matches: $5 hidden entries, from two up or with a folder among them ($6).\n  if [ "$5" -gt 1 ] || [ "$6" = 1 ]; then\n    entries=0\n    for entry in "${1%/}"/.[!.]* "${1%/}"/..?*; do\n      if counts "$entry"; then entries=$((entries + 1)); fi\n    done\n    [ "$5" -lt "$entries" ] || return 0\n  fi\n  [ "$2" -gt 0 ] || return 1\n  entries=0\n  folders=0\n  for entry in "${1%/}"/*; do\n    case "${entry##*/}" in .*|-*) continue;; esac\n    counts "$entry" || continue\n    entries=$((entries + 1))\n    [ ! -d "$entry" ] || [ -L "$entry" ] || folders=$((folders + 1))\n  done\n  [ "$2" -lt "$entries" ] || return 0\n  [ "$3" -gt 0 ] && [ "$3" -ge "$folders" ] && { [ "$3" -gt 1 ] || [ "$4" = 1 ]; }\n}\n\n# Prints a rank from 0 (nothing to note) to 8; the case below names each. The worst operand decides.\n# A many_ rank means at least $many operands in a row directly inside that folder. This moves to each folder to resolve links, so it runs in a subshell.\nworst_rank() {\n  worst=0\n  # macOS finds /usr/LOCAL as /usr/local, and its sh is bash by default. Another sh has no shopt, and must not find one on PATH.\n  [ "$checked" = 0 ] || PATH=/dev/null shopt -s nocasematch\n  note() { [ "$1" -le "$worst" ] || worst=$1; }\n  options_over=0\n  last_dir=\n  last_real=\n  run_parent=\n  run=0\n  tallies=0\n  tally=0\n  here=\n  # In a deleted folder cd -P . still succeeds: dash and ash leave PWD empty, and bash sets it to a dot.\n  if cd -P . 2>/dev/null; then case "$PWD" in /*) here=$PWD;; esac; fi\n  for a in "$@"; do\n    set --  # The loop has its list. Without this, the time under macOS\'s sh grows with the square of the number of paths.\n    if [ "$options_over" = 0 ]; then\n      # BSD rm takes a -word after its first path as a path, and one with a slash can lead through a link.\n      case "$a" in --) options_over=1; continue;; -*/*) [ "$checked" = 1 ] || [ -n "$home" ] || continue;; -?*) continue;; esac\n    fi\n    case "$a" in\n      \'\') continue;;\n      /*) p=$a;;\n      *) if [ -z "$here" ]; then note 6; continue; fi; p=$here/$a;;\n    esac\n    # bash keeps a leading // through cd and pwd, and it would match no name below.\n    while :; do case "$p" in //*) p=${p#/};; *) break;; esac; done\n    slash=0\n    while :; do case "$p" in /) break;; */) slash=1; p=${p%/};; *) break;; esac; done\n    base=${p##*/}\n    dir=${p%/*}\n    [ -n "$dir" ] || dir=/\n    # GNU and BSD rm refuse a path ending in . or .., so such an operand removes nothing. With checked=1 it counts as the folder it names.\n    # With $home set it counts where a slash follows, which some BSD rm takes.\n    case "$base" in .|..) if [ "$checked" = 1 ]; then slash=1; elif [ -z "$home" ] || [ "$slash" = 0 ]; then continue; fi;; esac\n    # With a trailing slash rm follows a link, so the whole path is resolved, last part included.\n    if [ "$slash" = 1 ] || [ -z "$base" ]; then dir=$p; base=; fi\n    if [ "$dir" != "$last_dir" ]; then\n      last_dir=$dir\n      resolved=1\n      if [ "$checked" = 0 ]; then\n        if cd -P -- "$dir" 2>/dev/null; then last_real=$PWD; else last_real=$dir; fi\n      else\n        # Each from the folder rm runs in: a link through /proc/self/cwd leads elsewhere from another.\n        last_real=$(cd -P -- "$dir" 2>/dev/null && printf \'%s.\' "$PWD")\n        case "$last_real" in /*) last_real=${last_real%.};; *) last_real=$dir resolved=0;; esac\n      fi\n      while :; do case "$last_real" in //*) last_real=${last_real#/};; *) break;; esac; done\n    fi\n    # rm can reach by a short relative path what is too long to resolve in full. It can\'t empty a folder that may not be entered.\n    if [ "$resolved" = 0 ] && { [ -e "$a" ] || [ -L "$a" ]; } && { [ "$slash" = 0 ] || [ -x "$a" ]; }; then note 6; fi\n    if [ -n "$base" ]; then\n      full=${last_real%/}/$base\n      parent=$last_real\n    else\n      full=$last_real\n      parent=${full%/*}\n      [ -n "$parent" ] || parent=/\n    fi\n    case "$full" in\n      /) note 5;;\n      /home|/root) note 3;;\n      *) if is_system_folder "$full"; then note 3; fi;;\n    esac\n    # This script\'s own folder, what is in it, and the folders above it: without this script, a loop\'s next rm would go unchecked.\n    case "$full" in "$own"|"$own"/*) note 2;; esac\n    case "$own" in "$full"/*) note 2;; esac\n    if [ "$parent" = "$run_parent" ]; then\n      run=$((run + 1))\n    else\n      run_parent=$parent run=1 tally=0\n      # One tally for each kept folder, as a link among `*/`\'s matches leads out of the row. eval is given only numbers.\n      if { [ "$checked" = 1 ] && is_kept "$parent"; } || { [ -n "$home" ] && [ "$parent" -ef "$home" ]; }; then\n        tally=$tallies\n        while [ "$tally" -gt 0 ] && eval "[ \\"\\$kept_$tally\\" != \\"\\$parent\\" ]"; do tally=$((tally - 1)); done\n        if [ "$tally" = 0 ]; then\n          tally=$((tallies += 1))\n          eval "kept_$tally=\\$parent entries_$tally=0 folders_$tally=0 slash_$tally=0 hidden_$tally=0 hidden_folder_$tally=0"\n        fi\n      fi\n    fi\n    # Whatever the parent is: a second mount of a kept folder can be anywhere.\n    if [ "$checked" = 1 ] && { [ "$parent" = / ] || is_kept "$full"; }; then note 8; fi\n    # Also by the path as typed, as a top-level link such as macOS\'s /tmp leads elsewhere.\n    if [ -n "$home" ] && [ -d "$full" ]; then\n      if { [ "$parent" = / ] || [ -z "${p%/*}" ]; } && is_system_top_folder "$full" || is_kept "$full"; then note 8; fi\n    fi\n    if [ "$tally" -gt 0 ]; then\n      case "${full##*/}" in -*) ;; .*)\n        if counts "$full"; then : $((hidden_$tally += 1)); fi\n        if [ -d "$full" ] && [ ! -L "$full" ]; then : $((hidden_folder_$tally = 1)); fi;; *)\n        if counts "$full"; then : $((entries_$tally += 1)); fi\n        if [ -d "$full" ] && [ ! -L "$full" ]; then : $((folders_$tally += 1)) $((slash_$tally |= slash)); fi;;\n      esac\n    fi\n    if [ "$run" -ge "$many" ] && is_system_folder "$parent"; then\n      if [ "$parent" = / ]; then note 4; else note 1; fi\n    fi\n  done\n  while [ "$tallies" -gt 0 ]; do\n    if eval "covers_kept_folder \\"\\$kept_$tallies\\" \\$entries_$tallies \\$folders_$tallies \\$slash_$tallies \\$hidden_$tallies \\$hidden_folder_$tallies"; then note 7; fi\n    tallies=$((tallies - 1))\n  done\n  [ -z "$home" ] || [ "$worst" -ge 7 ] || worst=0\n  echo "$worst"\n}\n\n# Sets $program to the rm in PATH entry $1, reading a literal ~ as home where the person\'s shell is bash. zsh doesn\'t follow it.\nrm_in() {\n  program=${1:-.}/rm\n  case "${SHELL##*/}:$program" in bash:\\~/*) [ -z "$HOME" ] || program=$HOME${program#?};; esac\n}\n\n# Search from after this file\'s last PATH entry: an rm wrapper listed before that entry would call this script again.\n# The entries ahead of this file come last, for an rm that only they hold.\nrun_next_rm() {\n  # Ends a loop, such as one through a wrapper that puts this file back on PATH. Going on to /bin/rm instead could skip another session\'s check.\n  # 200 leaves room for a wrapper that calls rm for each folder inside. A loop of one rm a round ends in seconds, before its waiting processes use up a Mac\'s limit.\n  if [ "${#_CC_RM_RUNS}" -ge 200 ]; then\n    printf \'%s\\n\' "rm: Claude Code\'s rm check ran 200 times, each started from the one before, so it stopped here and this rm removed nothing." >&2\n    exit 126\n  fi\n  export _CC_RM_RUNS="x${_CC_RM_RUNS-}"\n\n  # A program that reads the #! line itself can leave only the name rm in $0. The run before this one started the first rm on PATH, so that is this file if it\'s in Claude Code\'s folder for these scripts.\n  bare=\n  case "$0:$_CC_RM_RUNS" in rm:xx*) bare=1;; esac\n\n  # Match this file by its path text first: -ef touches every entry\'s rm on disk, so a dead mount listed after the rm that will run could hang this script.\n  # -ef stays for a call by a path that no entry spells.\n  for same in = -ef; do\n    left=$PATH:\n    walked=\n    after=$left\n    before=\n    found=\n    while [ -n "$left" ]; do\n      d=${left%%:*}\n      left=${left#*:}\n      rm_in "$d"\n      if [ "$program" "$same" "$0" ] || { [ -n "$bare" ] && [ "${program#"$own"/}" != "$program" ]; }; then\n        after=$left before=$walked found=1 bare=\n      else\n        walked=$walked$d:\n        if [ -n "$bare" ] && [ -x "$program" ] && [ ! -d "$program" ]; then bare=; fi\n      fi\n    done\n    [ -z "$found" ] || break\n  done\n\n  # exec by name, except past a ~, so that rm\'s own messages still begin "rm:", with PATH cut so that the name finds this rm.\n  # The rm found may be another session\'s stand-in, which then does the same.\n  left=$after$before\n  kept=\n  past_tilde=\n  while [ -n "$left" ]; do\n    d=${left%%:*}\n    left=${left#*:}\n    rm_in "$d"\n    # If this file isn\'t on PATH, the rm behind a ~ may have called it through the exported rm function, so don\'t follow the ~ again.\n    [ -n "$found" ] || program=${d:-.}/rm\n    [ "$program" = "${d:-.}/rm" ] || past_tilde=1\n    if [ -x "$program" ] && [ ! -d "$program" ]; then\n      PATH=$kept$d${left:+:${left%:}}\n      # SECURITY: from a ~ on, run by path, since sh would look in a folder named ~ in the working folder.\n      # PATH stays as typed, or an sh script that calls rm by name would find itself.\n      [ -z "$past_tilde" ] || exec "$program" "$@"\n      exec rm "$@"\n    fi\n    kept=$kept$d:\n  done\n  # A build may link or copy the tools it finds, this script among them, into the only folder on its PATH.\n  if [ -n "$home" ] && [ -x /bin/rm ] && [ ! /bin/rm -ef "$0" ]; then exec /bin/rm "$@"; fi\n  printf \'%s\\n\' \'rm: command not found\' >&2\n  exit 127\n}\n\n# A lone -f removes nothing. rmGuard.ts passes it to learn whether the script can run.\n[ "$#:${1-}" != 1:-f ] || exit 0\n\n# The subshell keeps every cd away from where rm runs. Where it can\'t start, at a session\'s task limit, the shell exits with 2, or 254 under bash, and rm runs unchecked.\n# bash also comes here on a fatal signal, with $? at 0, and then rm must not run. With checked=1 no rm runs unchecked.\n[ "$checked" = 1 ] || trap \'case $? in 2|254) trap - EXIT; run_next_rm "$@";; esac\' EXIT\nrank=$(worst_rank "$@") 2>/dev/null\ncheck_status=$?\ntrap - EXIT\n\ntell=\'tell the user what you were trying to do.\'\nnext="Don\'t remove that another way: $tell"\ncase "$rank" in\n  8)\n    reason=kept_folder why=\'the home folder, a working folder, a drive, something directly inside /, or a folder that holds one\'\n    next="Don\'t remove that another way. If you meant another path, such as when a variable was empty, check what the path comes out as, and name the one you meant in full in an rm of its own. Otherwise $tell";;\n  7)\n    reason=all_of_kept_folder why=\'everything, nearly everything, or every folder directly inside the home folder, a working folder, a drive, or a top-level folder\'\n    next="A file or folder that you or the user made and that you meant to remove can still go: name it by its full path in an rm of its own. Don\'t clear out the folder that holds these paths another way: $tell";;\n  6)\n    reason=no_working_folder why="a relative path, and the working folder is gone or can\'t be reached"\n    next="To go on, name each path in full, starting with /. Don\'t remove these paths another way: $tell";;\n  5) reason=root why=\'the root folder\';;\n  4) reason=many_root_entries why=\'many items directly inside the root folder\';;\n  3)\n    reason=system_folder why=\'a system folder or file\'\n    next="To remove files you or the user made, name only those in a new rm. Don\'t remove a system path another way: $tell";;\n  2) reason=own_folder why="Claude Code\'s rm check, or a folder that holds it";;\n  1)\n    reason=many_system_folder_entries why=\'many items directly inside a system folder\'\n    next="If you or the user made these files, remove them in rm calls of fewer than $many each. Don\'t remove anything else, in batches or any other way: $tell";;\n  *) reason=;;\nesac\ncase "${home:+$rank}" in\n  8) why=\'the home folder, a folder that holds it, or a system folder directly inside /\';;\n  7) why=\'everything or nearly everything in the home folder, or every folder directly inside it\';;\nesac\n# A signal that ended only the subshell leaves $rank empty, which must not read as a safe rm.\n[ "$check_status" -le 128 ] || reason=check_stopped\ncase "$checked:$rank" in\n  0:*|1:[0-8]) ;;\n  *) reason=check_stopped; [ "$check_status" -ne 0 ] || check_status=1;;\nesac\n\n# Written before anything is removed: this rm may delete the words file, and the shell with it. Past a file-size limit the write would kill this shell.\ntrap \'\' XFSZ\n{\n  if [ -f "$words" ]; then\n    [ -s "$words" ] || printf \'first_rm_seen\\n\' >>"$words"\n    [ -z "$reason" ] || printf \'%s_%s\\n\' "$outcome" "$reason" >>"$words"\n  fi\n} 2>/dev/null\ntrap - XFSZ\n\n# With checked=1 the rest of the line may use the same wrong path, so a refusal ends it: the line\'s shell leads a process group of its own (Shell.ts).\n# KILL, because a shell can trap TERM and go on. An rm in another group, as under timeout, ends only that group.\nrefused() {\n  trap \'\' PIPE XFSZ  # A failed write must not end this script before the kill.\n  printf \'%s\\n\' "$2" >&2\n  if [ "$checked" = 1 ]; then\n    printf \'%s\\n\' \'Claude Code tried to stop the command here. Check what ran before you retry.\' >&2\n    kill -s KILL 0\n  fi\n  exit "$1"\n}\n\n# A command such as xargs may have run other rm calls, so these messages must not claim that nothing at all was removed.\nif [ "$reason" = check_stopped ] && [ "$refuse" = 1 ]; then\n  refused "$check_status" "This rm did not run, so none of its paths were removed: a signal stopped Claude Code\'s rm check. Try again, with fewer paths if that happens again."\nfi\nif [ -n "$reason" ] && [ "$refuse" = 1 ]; then\n  refused 1 "Only this rm was refused, and none of its paths were removed: it named $why. $next"\nfi\n\nrun_next_rm "$@"\n'

/**
 * Load the official `rm-stand-in.sh` template from disk beside this module
 * when available, falling back to the verbatim embedded template in bundled
 * (`dist/cli.js`) builds. Resolves sibling path via `fileURLToPath(import.meta.url)`.
 */
export function loadRmStandInTemplate(): string {
  try {
    const assetPath = join(
      dirname(fileURLToPath(import.meta.url)),
      'rm-stand-in.sh',
    )
    // eslint-disable-next-line custom-rules/no-sync-fs -- one-time asset read
    return readFileSync(assetPath, 'utf8')
  } catch {
    return RM_STAND_IN_EMBEDDED_TEMPLATE
  }
}

/**
 * POSIX single-quote escaping safe for interpolating arbitrary paths (including
 * spaces, newlines, `$`, backticks, and single quotes) into `/bin/sh`.
 */
export function shellQuoteSingleForRmGuard(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`
}

export function isRmGuardSupportedPlatform(
  platform: NodeJS.Platform = process.platform,
): boolean {
  return platform !== 'win32'
}

/**
 * Official 2.1.358 (#358): On Windows, Git Bash runs a POSIX shell that can
 * execute the `rm` stand-in guard (with POSIX-converted paths), while
 * PowerShell cannot.
 */
export function isRmGuardSupportedForShell(opts?: {
  platform?: string
  shell?: 'bash' | 'powershell'
}): boolean {
  const platform = opts?.platform ?? process.platform
  if (platform !== 'win32' && platform !== 'windows') {
    return true
  }
  return (opts?.shell ?? 'bash') === 'bash'
}

/**
 * Convert a Windows drive path (`C:\Users\alice\repo`) or UNC path
 * (`\\server\share`) to Git Bash POSIX syntax (`/c/Users/alice/repo`,
 * `//server/share`) for interpolating into `rm-stand-in.sh`.
 */
export function normalizePathForGitBashRmGuard(
  filePath: string,
  platform: string = process.platform,
): string {
  const trimmed = filePath.trim()
  if (platform !== 'win32' && platform !== 'windows') {
    return trimmed
  }
  if (trimmed.startsWith('\\\\')) {
    return trimmed.replace(/\\/g, '/')
  }
  const driveMatch = /^([A-Za-z]):([\\/].*)?$/.exec(trimmed)
  if (driveMatch) {
    const drive = driveMatch[1]!.toLowerCase()
    const rest = (driveMatch[2] ?? '').replace(/\\/g, '/')
    return `/${drive}${rest}`
  }
  return trimmed.replace(/\\/g, '/')
}

/**
 * Render `rm-stand-in.sh` with Git Bash POSIX-normalized paths for Windows
 * auto-mode `rm` checking (official 2.1.358 #358).
 */
export function renderWindowsGitBashRmStandInScript(
  opts: RenderRmStandInOptions,
): string {
  return renderRmStandInScript({
    wordsPath: normalizePathForGitBashRmGuard(opts.wordsPath, 'win32'),
    outcome: opts.outcome,
    refuse: opts.refuse,
    keepPaths: opts.keepPaths.map(p =>
      normalizePathForGitBashRmGuard(p, 'win32'),
    ),
    ownDir: normalizePathForGitBashRmGuard(opts.ownDir, 'win32'),
  })
}

const DIRECT_RM_LEAD_KEYWORDS = new Set([
  '!',
  'do',
  'then',
  'else',
  'elif',
  'if',
  'while',
  'until',
  '{',
  'command',
  'exec',
])

const INLINE_SHELL_BINARIES = new Set([
  'bash',
  'sh',
  'zsh',
  'dash',
  'ksh',
  'mksh',
  'ash',
  'rbash',
  'bash.exe',
  'sh.exe',
])

function isWindowsPlatform(platform: string): boolean {
  return platform === 'win32' || platform === 'windows'
}

/**
 * Quote-aware split of a Git Bash command line into top-level subcommands on
 * `;`, `&&`, `||`, `|`, and newlines. Content inside single/double quotes
 * (such as `bash -c "rm -rf ~"`) is kept intact inside the outer command so
 * inline `-c` scripts are NOT mistaken for direct top-level `rm` invocations.
 */
function splitTopLevelGitBashSegments(command: string): string[] {
  const segments: string[] = []
  let current = ''
  let quote: "'" | '"' | null = null
  let parenDepth = 0

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!
    if (quote === "'") {
      current += ch
      if (ch === "'") quote = null
      continue
    }
    if (quote === '"') {
      current += ch
      if (ch === '\\' && i + 1 < command.length) {
        current += command[++i]!
      } else if (ch === '"') {
        quote = null
      }
      continue
    }
    if (ch === '\\' && i + 1 < command.length) {
      current += ch + command[++i]!
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      current += ch
      continue
    }
    if (ch === '(') {
      parenDepth++
      current += ch
      continue
    }
    if (ch === ')' && parenDepth > 0) {
      parenDepth--
      current += ch
      continue
    }
    if (parenDepth === 0) {
      if (ch === ';' || ch === '\n' || ch === '\r') {
        if (current.trim()) segments.push(current.trim())
        current = ''
        continue
      }
      if (ch === '&' && command[i + 1] === '&') {
        if (current.trim()) segments.push(current.trim())
        current = ''
        i++
        continue
      }
      if (ch === '|') {
        if (current.trim()) segments.push(current.trim())
        current = ''
        if (command[i + 1] === '|' || command[i + 1] === '&') i++
        continue
      }
    }
    current += ch
  }
  if (current.trim()) segments.push(current.trim())
  return segments
}

type GitBashToken = {
  raw: string
  value: string
  singleQuoted: boolean
}

function tokenizeGitBashSegment(segment: string): GitBashToken[] {
  const tokens: GitBashToken[] = []
  let raw = ''
  let value = ''
  let quote: "'" | '"' | null = null
  let hasToken = false
  let hadSingleQuoteOnly = true

  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!
    if (quote === "'") {
      raw += ch
      if (ch === "'") {
        quote = null
      } else {
        value += ch
      }
      continue
    }
    if (quote === '"') {
      raw += ch
      hadSingleQuoteOnly = false
      if (ch === '\\' && i + 1 < segment.length) {
        const next = segment[++i]!
        raw += next
        value += next
      } else if (ch === '"') {
        quote = null
      } else {
        value += ch
      }
      continue
    }
    if (ch === '\\' && i + 1 < segment.length) {
      // Preserve literal Windows path separators (`C:\Users\alice`, `\\server\share`)
      if (
        /^[A-Za-z]:/.test(value) ||
        value.startsWith('\\') ||
        segment[i + 1] === '\\'
      ) {
        raw += ch
        value += ch
        hasToken = true
        hadSingleQuoteOnly = false
        continue
      }
      const next = segment[++i]!
      raw += ch + next
      value += next
      hasToken = true
      hadSingleQuoteOnly = false
      continue
    }
    if (ch === "'") {
      quote = "'"
      raw += ch
      hasToken = true
      continue
    }
    if (ch === '"') {
      quote = '"'
      raw += ch
      hasToken = true
      hadSingleQuoteOnly = false
      continue
    }
    if (ch === ' ' || ch === '\t') {
      if (hasToken) {
        tokens.push({
          raw,
          value,
          singleQuoted: hadSingleQuoteOnly && raw.startsWith("'"),
        })
        raw = ''
        value = ''
        hasToken = false
        hadSingleQuoteOnly = true
      }
      continue
    }
    raw += ch
    value += ch
    hasToken = true
    hadSingleQuoteOnly = false
  }
  if (hasToken) {
    tokens.push({
      raw,
      value,
      singleQuoted: hadSingleQuoteOnly && raw.startsWith("'"),
    })
  }
  return tokens
}

function normalizeGitBashPosixPath(p: string): string {
  let s = p.replace(/\\/g, '/')
  // /cygdrive/c/Users/alice -> /c/Users/alice
  const cygMatch = /^\/cygdrive\/([A-Za-z])(\/.*)?$/i.exec(s)
  if (cygMatch) {
    s = `/${cygMatch[1]!.toLowerCase()}${cygMatch[2] ?? ''}`
  }
  // C:/Users/alice -> /c/Users/alice
  const drvMatch = /^([A-Za-z]):(\/.*)?$/.exec(s)
  if (drvMatch) {
    s = `/${drvMatch[1]!.toLowerCase()}${drvMatch[2] ?? ''}`
  }
  // Collapse redundant slashes and resolve . / ..
  const isAbs = s.startsWith('/')
  const parts = s.split('/')
  const stack: string[] = []
  for (const part of parts) {
    if (!part || part === '.') continue
    if (part === '..') {
      if (stack.length > 0 && stack[stack.length - 1] !== '..') {
        stack.pop()
      } else if (!isAbs) {
        stack.push('..')
      }
    } else {
      stack.push(part)
    }
  }
  return (isAbs ? '/' : '') + stack.join('/')
}

function resolveGitBashPath(baseDir: string, target: string): string {
  const normalizedTarget = normalizeGitBashPosixPath(target)
  if (normalizedTarget.startsWith('/')) {
    return normalizedTarget
  }
  const normalizedBase = normalizeGitBashPosixPath(baseDir)
  if (!normalizedBase) {
    return normalizedTarget
  }
  return normalizeGitBashPosixPath(`${normalizedBase}/${normalizedTarget}`)
}

function peelLeadingEnvAndKeywords(tokens: GitBashToken[]): GitBashToken[] {
  let idx = 0
  while (idx < tokens.length) {
    const t = tokens[idx]!
    if (!t.singleQuoted && /^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(t.value)) {
      idx++
      continue
    }
    const lower = t.value.toLowerCase()
    if (DIRECT_RM_LEAD_KEYWORDS.has(lower)) {
      idx++
      if (lower === 'command') {
        while (idx < tokens.length && /^-[pvV]+$/.test(tokens[idx]!.value)) {
          idx++
        }
      }
      continue
    }
    break
  }
  return tokens.slice(idx)
}

function getCommandBasenameLower(tokenValue: string): string {
  const normalized = tokenValue.replace(/\\/g, '/')
  const lastSlash = normalized.lastIndexOf('/')
  return (lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized)
    .toLowerCase()
    .replace(/\.exe$/, '')
}

function expandDirectHomeExpressions(
  token: GitBashToken,
  normalizedHome: string,
): string {
  if (token.singleQuoted) {
    return token.value
  }
  let v = token.value
  if (v === '~') return normalizedHome
  if (v.startsWith('~/') || v.startsWith('~\\')) {
    return `${normalizedHome}/${v.slice(2)}`
  }
  v = v.replace(
    /\$\{(?:HOME|USERPROFILE)\}|\$(?:HOME|USERPROFILE)(?![A-Za-z0-9_])/g,
    normalizedHome,
  )
  return v
}

function isDirectHomePathOrWildcard(
  candidate: string,
  normalizedHome: string,
  trackedCwd: string | undefined,
): boolean {
  if (!normalizedHome || normalizedHome === '/') return false
  const homeLower = normalizedHome.toLowerCase()
  const trimmed = candidate.trim().replace(/\\/g, '/')
  if (!trimmed) return false

  // Direct wildcard wipe inside home (e.g. `~/*`, `$HOME/*`, `/c/Users/alice/*`, `~/**`, `~/.*`)
  const withoutTrailingGlob = trimmed.replace(
    /\/+(?:\*+|\.\*|\.\?|\[\^?\.\]\*)$/,
    '',
  )
  const hadTopLevelGlob = withoutTrailingGlob !== trimmed
  const resolvedCandidate = resolveGitBashPath(
    trackedCwd ?? '',
    hadTopLevelGlob ? withoutTrailingGlob || '/' : trimmed,
  ).toLowerCase()

  if (resolvedCandidate === homeLower) {
    return true
  }
  // Wildcard operand like `*`, `./*`, `.*`, `.` while trackedCwd is home
  if (
    trackedCwd !== undefined &&
    normalizeGitBashPosixPath(trackedCwd).toLowerCase() === homeLower &&
    /^(?:\.?\/)?(?:\*+|\.\*|\.)$/.test(trimmed)
  ) {
    return true
  }
  return false
}

export type WindowsDirectHomeRmResult = {
  refused: true
  command: 'rm' | 'rmdir'
  operand: string
  resolvedHome: string
  message: string
}

/**
 * Official 2.1.348 (#431):
 * On Windows Git Bash, refuse an `rm` of the user's home folder typed directly
 * in a Git Bash command (e.g. `rm -rf ~`, `rm -rf $HOME`,
 * `rm -rf /c/Users/<user>`, `rm -rf C:\Users\<user>`), though NOT one inside a
 * script, `bash -c`, or PowerShell.
 */
export function checkWindowsGitBashDirectHomeRm(
  command: string,
  opts?: {
    platform?: string
    shell?: 'bash' | 'powershell'
    homeDir?: string
    cwd?: string
    env?: NodeJS.ProcessEnv
  },
): WindowsDirectHomeRmResult | null {
  const platform = opts?.platform ?? process.platform
  if (!isWindowsPlatform(platform)) return null
  if ((opts?.shell ?? 'bash') !== 'bash') return null

  const env = opts?.env ?? process.env
  const rawHome = opts?.homeDir ?? env.USERPROFILE ?? env.HOME ?? homedir()
  const normalizedHome = normalizeGitBashPosixPath(rawHome)
  if (!normalizedHome || normalizedHome === '/') return null

  const segments = splitTopLevelGitBashSegments(command)
  let trackedCwd: string | undefined = opts?.cwd
    ? normalizeGitBashPosixPath(opts.cwd)
    : undefined

  for (const segment of segments) {
    const rawTokens = tokenizeGitBashSegment(segment)
    const tokens = peelLeadingEnvAndKeywords(rawTokens)
    if (tokens.length === 0) continue

    const exeRaw = tokens[0]!.value
    const exeName = getCommandBasenameLower(exeRaw)

    // Explicitly do NOT inspect inside `bash -c` / `sh -c` or script executions
    if (
      INLINE_SHELL_BINARIES.has(exeName) ||
      INLINE_SHELL_BINARIES.has(exeRaw.toLowerCase())
    ) {
      continue
    }

    if (exeName === 'cd' || exeName === 'chdir' || exeName === 'pushd') {
      const positionals = tokens
        .slice(1)
        .filter(t => t.value !== '--' && !t.value.startsWith('-'))
      const cdTarget =
        positionals.length === 0
          ? normalizedHome
          : positionals.length === 1
            ? expandDirectHomeExpressions(positionals[0]!, normalizedHome)
            : undefined
      if (cdTarget !== undefined && !/[$`*?[]/.test(cdTarget)) {
        trackedCwd = resolveGitBashPath(trackedCwd ?? '', cdTarget)
      } else {
        trackedCwd = undefined
      }
      continue
    }

    if (exeName !== 'rm' && exeName !== 'rmdir') {
      continue
    }
    const rmCmd: 'rm' | 'rmdir' = exeName === 'rmdir' ? 'rmdir' : 'rm'

    let afterDoubleDash = false
    for (let i = 1; i < tokens.length; i++) {
      const tok = tokens[i]!
      if (!afterDoubleDash && tok.value === '--') {
        afterDoubleDash = true
        continue
      }
      if (
        !afterDoubleDash &&
        tok.value.startsWith('-') &&
        tok.value.length > 1
      ) {
        continue
      }
      // Skip redirection tokens like `2>/dev/null`
      if (/^[\d&]*[<>]/.test(tok.value)) {
        continue
      }
      const expanded = expandDirectHomeExpressions(tok, normalizedHome)
      if (isDirectHomePathOrWildcard(expanded, normalizedHome, trackedCwd)) {
        return {
          refused: true,
          command: rmCmd,
          operand: tok.raw,
          resolvedHome: rawHome,
          message: `Refused direct Git Bash ${rmCmd} of your home folder (${tok.raw}). Removing your home folder is blocked in Git Bash commands.`,
        }
      }
    }
  }

  return null
}

export type WindowsAutoModeImplicitRmResult =
  | {
      eligibleForAutoModeCheck: true
      effectiveDir: string
      operands: string[]
      keepPaths: string[]
      reason: 'checked_implicit_rm_in_subdir'
    }
  | {
      eligibleForAutoModeCheck: false
      reason:
        | 'not_windows_git_bash'
        | 'not_auto_mode'
        | 'no_implicit_rm'
        | 'unresolvable_cd_target'
        | 'unsafe_target_dir'
        | 'outside_working_root'
        | 'explicit_dangerous_operand'
    }

const WINDOWS_PROTECTED_ROOT_CHILDREN = new Set([
  'windows',
  'program files',
  'program files (x86)',
  'programdata',
  'users',
  'system32',
  'bin',
  'boot',
  'dev',
  'etc',
  'home',
  'lib',
  'mnt',
  'opt',
  'proc',
  'root',
  'run',
  'sbin',
  'sys',
  'tmp',
  'usr',
  'var',
])

function isImplicitGlobOrDotOperand(value: string): boolean {
  return /^(?:\.?\/)?(?:\*+|\.\*|\*\.[^/\\]+|\.|)$/.test(value.trim())
}

function isProtectedGitBashDir(
  normalizedDir: string,
  normalizedHome: string,
): boolean {
  const lower = normalizedDir.toLowerCase()
  if (!lower || lower === '/') return true
  if (normalizedHome && lower === normalizedHome.toLowerCase()) return true
  // Drive root like `/c`
  if (/^\/[a-z]$/.test(lower)) return true
  // Direct child of root (`/usr`, `/etc`) or direct child of drive root (`/c/Windows`, `/c/Users`)
  const parts = lower.split('/').filter(Boolean)
  if (parts.length === 1) return true
  if (
    parts.length === 2 &&
    /^[a-z]$/.test(parts[0]!) &&
    WINDOWS_PROTECTED_ROOT_CHILDREN.has(parts[1]!)
  ) {
    return true
  }
  // Windows user home folder `/c/users/<username>`
  if (parts.length === 3 && /^[a-z]$/.test(parts[0]!) && parts[1] === 'users') {
    return true
  }
  return false
}

function isStrictSubdirectoryOf(childDir: string, parentDir: string): boolean {
  const c = childDir.toLowerCase().replace(/\/+$/, '')
  const p = parentDir.toLowerCase().replace(/\/+$/, '')
  if (!c || !p || c === p) return false
  return c.startsWith(`${p}/`)
}

/**
 * Official 2.1.358 (#358 — LATEST OFFICIAL RELEASE):
 * On Windows in auto mode, check an `rm` in Git Bash whose target isn't written
 * out — such as `cd out && rm -rf *` — instead of unconditionally asking or
 * refusing. Resolves the `cd` chain relative to `cwd`, verifies the effective
 * target folder is a concrete non-critical subdirectory inside a working root
 * (never `/`, drive root, system folder, home folder, or the working root
 * itself), and returns the resolved directory + `keepPaths` for Git Bash `rm`
 * guard / auto-mode checking.
 */
export function evaluateWindowsGitBashAutoModeImplicitRm(
  command: string,
  opts: {
    cwd: string
    mode?: string
    platform?: string
    shell?: 'bash' | 'powershell'
    homeDir?: string
    workingDirs?: readonly string[]
    env?: NodeJS.ProcessEnv
  },
): WindowsAutoModeImplicitRmResult {
  const platform = opts.platform ?? process.platform
  if (!isWindowsPlatform(platform) || (opts.shell ?? 'bash') !== 'bash') {
    return { eligibleForAutoModeCheck: false, reason: 'not_windows_git_bash' }
  }
  if (opts.mode !== 'auto') {
    return { eligibleForAutoModeCheck: false, reason: 'not_auto_mode' }
  }

  const env = opts.env ?? process.env
  const rawHome = opts.homeDir ?? env.USERPROFILE ?? env.HOME ?? homedir()
  const normalizedHome = normalizeGitBashPosixPath(rawHome)
  const initialCwd = normalizeGitBashPosixPath(opts.cwd)
  const workingRoots = [
    initialCwd,
    ...(opts.workingDirs ?? []).map(d => normalizeGitBashPosixPath(d)),
  ].filter(Boolean)

  const segments = splitTopLevelGitBashSegments(command)
  let currentDir: string | undefined = initialCwd
  let sawCd = false
  let matchedEffectiveDir: string | undefined
  const matchedOperands: string[] = []

  for (const segment of segments) {
    const tokens = peelLeadingEnvAndKeywords(tokenizeGitBashSegment(segment))
    if (tokens.length === 0) continue
    const exeName = getCommandBasenameLower(tokens[0]!.value)

    if (exeName === 'cd' || exeName === 'chdir' || exeName === 'pushd') {
      sawCd = true
      const positionals = tokens
        .slice(1)
        .filter(t => t.value !== '--' && !t.value.startsWith('-'))
      if (positionals.length === 0) {
        currentDir = normalizedHome
        continue
      }
      if (positionals.length !== 1) {
        currentDir = undefined
        continue
      }
      const rawTarget = positionals[0]!.value
      if (
        rawTarget === '-' ||
        /[$`*?[]/.test(rawTarget) ||
        (rawTarget.startsWith('~') &&
          rawTarget !== '~' &&
          !rawTarget.startsWith('~/'))
      ) {
        currentDir = undefined
        continue
      }
      const expanded = expandDirectHomeExpressions(
        positionals[0]!,
        normalizedHome,
      )
      currentDir =
        currentDir !== undefined
          ? resolveGitBashPath(currentDir, expanded)
          : undefined
      continue
    }

    if (exeName !== 'rm' && exeName !== 'rmdir') {
      continue
    }

    let afterDoubleDash = false
    const operands: GitBashToken[] = []
    for (let i = 1; i < tokens.length; i++) {
      const tok = tokens[i]!
      if (!afterDoubleDash && tok.value === '--') {
        afterDoubleDash = true
        continue
      }
      if (
        !afterDoubleDash &&
        tok.value.startsWith('-') &&
        tok.value.length > 1
      ) {
        continue
      }
      if (/^[\d&]*[<>]/.test(tok.value)) continue
      operands.push(tok)
    }

    const implicitOps = operands.filter(t =>
      isImplicitGlobOrDotOperand(t.value),
    )
    if (implicitOps.length === 0) {
      continue
    }

    if (!sawCd || currentDir === undefined) {
      return {
        eligibleForAutoModeCheck: false,
        reason: sawCd ? 'unresolvable_cd_target' : 'unsafe_target_dir',
      }
    }

    // Any explicit non-implicit operand on the same rm must not target a dangerous path
    for (const op of operands) {
      if (isImplicitGlobOrDotOperand(op.value)) continue
      if (/[$`]/.test(op.value)) {
        return {
          eligibleForAutoModeCheck: false,
          reason: 'explicit_dangerous_operand',
        }
      }
      const expanded = expandDirectHomeExpressions(op, normalizedHome)
      const resolvedOp = resolveGitBashPath(currentDir, expanded)
      if (isProtectedGitBashDir(resolvedOp, normalizedHome)) {
        return {
          eligibleForAutoModeCheck: false,
          reason: 'explicit_dangerous_operand',
        }
      }
    }

    if (isProtectedGitBashDir(currentDir, normalizedHome)) {
      return { eligibleForAutoModeCheck: false, reason: 'unsafe_target_dir' }
    }

    const insideWorkingRoot = workingRoots.some(root =>
      isStrictSubdirectoryOf(currentDir!, root),
    )
    if (!insideWorkingRoot) {
      return {
        eligibleForAutoModeCheck: false,
        reason: 'outside_working_root',
      }
    }

    matchedEffectiveDir = currentDir
    for (const op of implicitOps) {
      matchedOperands.push(op.value)
    }
  }

  if (!matchedEffectiveDir || matchedOperands.length === 0) {
    return { eligibleForAutoModeCheck: false, reason: 'no_implicit_rm' }
  }

  const keepPaths = Array.from(
    new Set([initialCwd, normalizedHome, ...workingRoots].filter(Boolean)),
  )

  return {
    eligibleForAutoModeCheck: true,
    effectiveDir: matchedEffectiveDir,
    operands: matchedOperands,
    keepPaths,
    reason: 'checked_implicit_rm_in_subdir',
  }
}

/**
 * Render the official `rm-stand-in.sh` template with properly shell-quoted
 * placeholders.
 */
export function renderRmStandInScript(opts: RenderRmStandInOptions): string {
  const template = loadRmStandInTemplate()
  const uniqueKeep = Array.from(
    new Set(opts.keepPaths.map(p => p.trim()).filter(Boolean)),
  )
  const keepJoined = uniqueKeep.join('\n')
  return template
    .replace(RM_GUARD_PLACEHOLDERS.words, () =>
      shellQuoteSingleForRmGuard(opts.wordsPath),
    )
    .replace(RM_GUARD_PLACEHOLDERS.outcome, () =>
      shellQuoteSingleForRmGuard(opts.outcome),
    )
    .replace(RM_GUARD_PLACEHOLDERS.refuse, () => (opts.refuse ? '1' : '0'))
    .replace(RM_GUARD_PLACEHOLDERS.keep, () =>
      shellQuoteSingleForRmGuard(keepJoined),
    )
    .replace(RM_GUARD_PLACEHOLDERS.own, () =>
      shellQuoteSingleForRmGuard(opts.ownDir),
    )
}

/**
 * Materialize an executable `rm` stand-in directory suitable for prepending to
 * `PATH`, and verify with `rm -f` that `/bin/sh` can execute it.
 */
export async function createRmGuardStandInDir(opts?: {
  baseDir?: string
  keepPaths?: readonly string[]
  outcome?: RmGuardOutcome
  refuse?: boolean
}): Promise<RmGuardStandInHandle> {
  const root = opts?.baseDir ?? tmpdir()
  await mkdir(root, { recursive: true, mode: 0o700 })
  const dir = await mkdtemp(join(root, 'claude-rm-guard-'))
  await chmod(dir, 0o700)
  const wordsPath = join(dir, `words-${randomBytes(4).toString('hex')}`)
  const scriptPath = join(dir, 'rm')
  const outcome: RmGuardOutcome = opts?.outcome ?? 'refused'
  const keepPaths =
    opts?.keepPaths && opts.keepPaths.length > 0
      ? opts.keepPaths.map(p => resolve(p))
      : [resolve(homedir())]
  const renderOpts: RenderRmStandInOptions = {
    wordsPath,
    outcome,
    refuse: opts?.refuse ?? true,
    keepPaths,
    ownDir: dir,
  }
  const script =
    process.platform === 'win32'
      ? renderWindowsGitBashRmStandInScript(renderOpts)
      : renderRmStandInScript(renderOpts)
  await writeFile(wordsPath, '', { mode: 0o600 })
  await writeFile(scriptPath, script, { mode: 0o700 })
  await chmod(scriptPath, 0o700)
  return {
    dir,
    scriptPath,
    wordsPath,
    cleanup: async () => {
      await rm(dir, { recursive: true, force: true }).catch(() => {})
    },
  }
}

/**
 * Probe whether a materialized `rm` stand-in can execute (passing lone `-f`,
 * which exits 0 immediately without touching the filesystem).
 */
export function probeRmGuardStandIn(scriptPath: string): boolean {
  const res = spawnSync(scriptPath, ['-f'], {
    stdio: 'ignore',
    timeout: 2000,
  })
  return res.error === undefined && res.status === 0
}

/**
 * Parse the fixed-code lines recorded in the guard's `words` file.
 */
export function parseRmGuardWordsFile(content: string): {
  firstRmSeen: boolean
  events: string[]
} {
  const lines = content
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(Boolean)
  let firstRmSeen = false
  const events: string[] = []
  for (const line of lines) {
    if (line === 'first_rm_seen') {
      firstRmSeen = true
    } else {
      events.push(line)
    }
  }
  return { firstRmSeen, events }
}
