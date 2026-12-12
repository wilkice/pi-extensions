/**
 * SSH Remote Execution Example
 *
 * Demonstrates delegating tool operations to a remote machine via SSH.
 * When --ssh is provided, read/write/edit/bash run on the remote.
 *
 * Usage:
 *   pi -e ./ssh.ts --ssh user@host
 *   pi -e ./ssh.ts --ssh user@host:/remote/path
 *   pi -e ./ssh.ts --ssh dev-server
 *   pi -e ./ssh.ts --ssh dev-server:/remote/path
 *
 * SSH destinations are passed directly to OpenSSH, so Host aliases from
 * ~/.ssh/config (including Include, ProxyJump, IdentityFile, etc.) work without
 * parsing the config in this extension.
 *
 * Requirements:
 *   - SSH key-based auth (non-interactive; password prompts fail fast)
 *   - bash on remote
 */

import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
    type BashOperations,
    createBashTool,
    createEditTool,
    createReadTool,
    createWriteTool,
    type EditOperations,
    type ReadOperations,
    type WriteOperations,
} from "@earendil-works/pi-coding-agent";

const LOCAL_RESOURCE_ROOTS = [resolve(homedir(), ".pi"), resolve(homedir(), ".agents")];

function isLocalResourcePath(filePath: string): boolean {
    if (!isAbsolute(filePath)) return false;

    const resolvedPath = resolve(filePath);
    return LOCAL_RESOURCE_ROOTS.some((root) => {
        const relativePath = relative(root, resolvedPath);
        return (
            relativePath === "" ||
            (relativePath !== ".." && !relativePath.startsWith(`..${sep}`) && !isAbsolute(relativePath))
        );
    });
}

// Pi saves pasted clipboard images to the local tmpdir and inserts that path into the prompt.
// See docs/adr/0001-ssh-read-pasted-images-locally.md.
const CLIPBOARD_IMAGE_NAME = /^pi-clipboard-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(png|jpg|webp|gif)$/i;
const LOCAL_TMP_DIRS = (() => {
    const dirs = new Set([resolve(tmpdir())]);
    try {
        // On macOS tmpdir() is under /var, a symlink to /private/var.
        dirs.add(realpathSync(tmpdir()));
    } catch {}
    return [...dirs].map(normalizeForCompare);
})();

function normalizeForCompare(p: string): string {
    return process.platform === "win32" ? p.toLowerCase() : p;
}

function isClipboardImagePath(filePath: string): boolean {
    if (!isAbsolute(filePath)) return false;

    const resolvedPath = resolve(filePath);
    return (
        CLIPBOARD_IMAGE_NAME.test(basename(resolvedPath)) &&
        LOCAL_TMP_DIRS.includes(normalizeForCompare(dirname(resolvedPath)))
    );
}

// ssh prompts for passwords, key passphrases and unknown host keys on /dev/tty,
// never on stdin. This extension has no way to answer those prompts, so make ssh
// fail fast (BatchMode) and bound every connection instead of blocking forever.
const SSH_OPTIONS = [
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=10",
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=4",
];
const SSH_TIMEOUT_MS = 60_000;

function spawnSsh(remote: string, command: string) {
    return spawn("ssh", [...SSH_OPTIONS, "--", remote, command], {
        stdio: ["ignore", "pipe", "pipe"],
        // Run without a controlling terminal: even if an option re-enables an
        // interactive prompt, ssh cannot open /dev/tty and fails immediately
        // instead of hanging on an invisible prompt.
        detached: process.platform !== "win32",
    });
}

function sshHint(stderr: string): string {
    if (/permission denied|password|passphrase/i.test(stderr)) {
        return "\n(ssh.ts runs non-interactively: configure key-based auth, e.g. `ssh-copy-id <host>`, or use an ~/.ssh/config Host alias with IdentityFile)";
    }
    if (/host key verification failed|authenticity of host|remote host identification/i.test(stderr)) {
        return "\n(ssh.ts runs non-interactively: trust the host key first by running `ssh <host>` in a terminal)";
    }
    return "";
}

function sshExec(remote: string, command: string, timeoutMs = SSH_TIMEOUT_MS): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        const child = spawnSsh(remote, command);
        const chunks: Buffer[] = [];
        const errChunks: Buffer[] = [];
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const finish = (fn: () => void) => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            fn();
        };
        timer = setTimeout(() => {
            child.kill();
            finish(() => reject(new Error(`SSH timed out after ${timeoutMs / 1000}s: ${remote}`)));
        }, timeoutMs);
        child.stdout.on("data", (data) => chunks.push(data));
        child.stderr.on("data", (data) => errChunks.push(data));
        child.on("error", (e) => finish(() => reject(e)));
        child.on("close", (code) =>
            finish(() => {
                if (code !== 0) {
                    const stderr = Buffer.concat(errChunks).toString();
                    reject(new Error(`SSH failed (${code}): ${stderr}${sshHint(stderr)}`));
                } else {
                    resolve(Buffer.concat(chunks));
                }
            }),
        );
    });
}

function createRemoteReadOps(remote: string, remoteCwd: string, localCwd: string): ReadOperations {
    const toRemote = (p: string) => p.replace(localCwd, remoteCwd);
    return {
        readFile: (p) => sshExec(remote, `cat ${JSON.stringify(toRemote(p))}`),
        access: (p) => sshExec(remote, `test -r ${JSON.stringify(toRemote(p))}`).then(() => {}),
        detectImageMimeType: async (p) => {
            try {
                const r = await sshExec(remote, `file --mime-type -b ${JSON.stringify(toRemote(p))}`);
                const m = r.toString().trim();
                return ["image/jpeg", "image/png", "image/gif", "image/webp"].includes(m) ? m : null;
            } catch {
                return null;
            }
        },
    };
}

function createRemoteWriteOps(remote: string, remoteCwd: string, localCwd: string): WriteOperations {
    const toRemote = (p: string) => p.replace(localCwd, remoteCwd);
    return {
        writeFile: async (p, content) => {
            const b64 = Buffer.from(content).toString("base64");
            await sshExec(remote, `echo ${JSON.stringify(b64)} | base64 -d > ${JSON.stringify(toRemote(p))}`);
        },
        mkdir: (dir) => sshExec(remote, `mkdir -p ${JSON.stringify(toRemote(dir))}`).then(() => {}),
    };
}

function createRemoteEditOps(remote: string, remoteCwd: string, localCwd: string): EditOperations {
    const r = createRemoteReadOps(remote, remoteCwd, localCwd);
    const w = createRemoteWriteOps(remote, remoteCwd, localCwd);
    return { readFile: r.readFile, access: r.access, writeFile: w.writeFile };
}

function createRemoteBashOps(remote: string, remoteCwd: string, localCwd: string): BashOperations {
    const toRemote = (p: string) => p.replace(localCwd, remoteCwd);
    return {
        exec: (command, cwd, { onData, signal, timeout }) =>
            new Promise((resolve, reject) => {
                const cmd = `cd ${JSON.stringify(toRemote(cwd))} && ${command}`;
                const child = spawnSsh(remote, cmd);
                let timedOut = false;
                const timer = timeout
                    ? setTimeout(() => {
                            timedOut = true;
                            child.kill();
                        }, timeout * 1000)
                    : undefined;
                child.stdout.on("data", onData);
                child.stderr.on("data", onData);
                child.on("error", (e) => {
                    if (timer) clearTimeout(timer);
                    reject(e);
                });
                const onAbort = () => child.kill();
                signal?.addEventListener("abort", onAbort, { once: true });
                child.on("close", (code) => {
                    if (timer) clearTimeout(timer);
                    signal?.removeEventListener("abort", onAbort);
                    if (signal?.aborted) reject(new Error("aborted"));
                    else if (timedOut) reject(new Error(`timeout:${timeout}`));
                    else resolve({ exitCode: code });
                });
            }),
    };
}

export default function (pi: ExtensionAPI) {
    pi.registerFlag("ssh", {
        description: "SSH remote or ~/.ssh/config alias, optionally followed by :/path",
        type: "string",
    });

    const localCwd = process.cwd();
    const localRead = createReadTool(localCwd);
    const localWrite = createWriteTool(localCwd);
    const localEdit = createEditTool(localCwd);
    const localBash = createBashTool(localCwd);

    // Resolved lazily on session_start (CLI flags not available during factory)
    let resolvedSsh: { remote: string; remoteCwd: string } | null = null;

    const getSsh = () => resolvedSsh;

    pi.registerTool({
        ...localRead,
        promptSnippet: "Read file contents",
        promptGuidelines: ["Use read to examine files instead of cat or sed."],
        async execute(id, params, signal, onUpdate, _ctx) {
            const ssh = getSsh();
            if (!ssh || isLocalResourcePath(params.path) || isClipboardImagePath(params.path)) {
                return localRead.execute(id, params, signal, onUpdate);
            }

            const tool = createReadTool(localCwd, {
                operations: createRemoteReadOps(ssh.remote, ssh.remoteCwd, localCwd),
            });
            return tool.execute(id, params, signal, onUpdate);
        },
    });

    pi.registerTool({
        ...localWrite,
        promptSnippet: "Create or overwrite files",
        promptGuidelines: ["Use write only for new files or complete rewrites."],
        async execute(id, params, signal, onUpdate, _ctx) {
            const ssh = getSsh();
            if (ssh) {
                const tool = createWriteTool(localCwd, {
                    operations: createRemoteWriteOps(ssh.remote, ssh.remoteCwd, localCwd),
                });
                return tool.execute(id, params, signal, onUpdate);
            }
            return localWrite.execute(id, params, signal, onUpdate);
        },
    });

    pi.registerTool({
        ...localEdit,
        promptSnippet: "Make precise file edits with exact text replacement, including multiple disjoint edits in one call",
        promptGuidelines: [
            "Use edit for precise changes (edits[].oldText must match exactly)",
            "When changing multiple separate locations in one file, use one edit call with multiple entries in edits[] instead of multiple edit calls",
            "Each edits[].oldText is matched against the original file, not after earlier edits are applied. Do not emit overlapping or nested edits. Merge nearby changes into one edit.",
            "Keep edits[].oldText as small as possible while still being unique in the file. Do not pad with large unchanged regions.",
        ],
        async execute(id, params, signal, onUpdate, _ctx) {
            const ssh = getSsh();
            if (ssh) {
                const tool = createEditTool(localCwd, {
                    operations: createRemoteEditOps(ssh.remote, ssh.remoteCwd, localCwd),
                });
                return tool.execute(id, params, signal, onUpdate);
            }
            return localEdit.execute(id, params, signal, onUpdate);
        },
    });

    pi.registerTool({
        ...localBash,
        async execute(id, params, signal, onUpdate, _ctx) {
            const ssh = getSsh();
            if (ssh) {
                const tool = createBashTool(localCwd, {
                    operations: createRemoteBashOps(ssh.remote, ssh.remoteCwd, localCwd),
                });
                return tool.execute(id, params, signal, onUpdate);
            }
            return localBash.execute(id, params, signal, onUpdate);
        },
    });

    pi.on("session_start", async (_event, ctx) => {
        // Resolve SSH config now that CLI flags are available
        const arg = pi.getFlag("ssh") as string | undefined;
        if (arg) {
            const pathSeparator = arg.indexOf(":");
            if (pathSeparator !== -1) {
                const remote = arg.slice(0, pathSeparator);
                const remoteCwd = arg.slice(pathSeparator + 1);
                resolvedSsh = { remote, remoteCwd };
            } else {
                // OpenSSH resolves user@host and Host aliases from ~/.ssh/config.
                // With no path given, evaluate pwd on the resolved remote.
                const remote = arg;
                try {
                    const pwd = (await sshExec(remote, "pwd")).toString().trim();
                    resolvedSsh = { remote, remoteCwd: pwd };
                } catch (error) {
                    // Never fall back to local execution silently: the agent would
                    // then edit the wrong machine.
                    const message = `SSH setup failed for ${remote}: ${(error as Error).message}`;
                    ctx.ui.notify(message.replace(/\n/g, " "), "error");
                    throw new Error(message);
                }
            }
            ctx.ui.setStatus("ssh", ctx.ui.theme.fg("accent", `SSH: ${resolvedSsh.remote}:${resolvedSsh.remoteCwd}`));
            ctx.ui.notify(`SSH mode: ${resolvedSsh.remote}:${resolvedSsh.remoteCwd}`, "info");
        }
    });

    // Handle user ! commands via SSH
    pi.on("user_bash", (_event) => {
        const ssh = getSsh();
        if (!ssh) return; // No SSH, use local execution
        return { operations: createRemoteBashOps(ssh.remote, ssh.remoteCwd, localCwd) };
    });

    // Replace local cwd with remote cwd in the structured system prompt (<cwd> section)
    pi.on("before_agent_start", async (event) => {
        const ssh = getSsh();
        if (ssh) {
            event.systemPromptOptions.cwd = ssh.remoteCwd;
        }
    });
}
