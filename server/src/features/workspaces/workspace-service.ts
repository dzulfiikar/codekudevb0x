import { encrypt } from "../../infrastructure/encryption.js";
import { buildSeedIso } from "../../integrations/cloud-init/seed-iso-builder.js";
import type { ProxmoxClient } from "../../integrations/proxmox/proxmox-client.js";
import { workspaceRepository, type WorkspaceRecord } from "./workspace-repository.js";
import type { Project, Workspace, WorkspaceCommandResult, WorkspaceStatus } from "../../shared/api-types.js";
import { ConflictError, InvalidInputError, NotFoundError, toErrorMessage } from "../../shared/errors.js";
import { quoteForShell } from "../../shared/shell.js";
import { sleep } from "../../shared/sleep.js";
import { hostService } from "../hosts/host-service.js";
import { projectRepository } from "../projects/project-repository.js";
import { projectService } from "../projects/project-service.js";
import { eventService } from "../events/event-service.js";

type CreateWorkspaceInput = {
  hostId: string;
  name: string;
  githubToken?: string;
  username: string;
  sshPublicKey?: string;
  password?: string;
  agentClis: string[];
  cores: number;
  memoryMb: number;
  diskGb: number;
  firstProjectRepoUrl?: string;
};

const busyStatuses: WorkspaceStatus[] = ["cloning_vm", "configuring_vm", "starting", "installing_tools", "deleting"];
const agentCliInstallCommands: Record<string, string> = {
  claude: "curl -fsSL https://claude.ai/install.sh | bash",
  antigravity: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
};
const reservedUsernames = new Set([
  "root", "ubuntu", "daemon", "bin", "sys", "sync", "games", "man", "lp", "mail", "news", "uucp", "proxy",
  "www-data", "backup", "list", "irc", "gnats", "nobody", "systemd-network", "systemd-resolve",
  "systemd-timesync", "messagebus", "syslog", "sshd", "docker", "admin", "sudo", "lxd", "polkitd", "_apt",
  "tss", "uuidd", "tcpdump", "landscape", "fwupd-refresh", "pollinate", "usbmux", "dnsmasq",
]);

function requiredSetupCommands(username: string) {
  const user = quoteForShell(username);
  const home = quoteForShell(`/home/${username}`);
  return [
    "curl -fsSL https://deb.nodesource.com/setup_22.x | bash - && apt-get install -y nodejs",
    `install -d -o ${user} -g ${user} ${home}/projects`,
    `install -d -m 700 -o ${user} -g ${user} ${home}/.ssh && ssh-keyscan github.com >> ${home}/.ssh/known_hosts && chown ${user}:${user} ${home}/.ssh/known_hosts`,
    `grep -q '.local/bin' ${home}/.bashrc || echo 'export PATH="$HOME/.local/bin:$PATH"' >> ${home}/.bashrc`,
  ];
}
const isoStorage = "local";
const seedIsoFilename = (vmid: number) => `workspace-${vmid}-seed.iso`;

function toWorkspaceResponse(record: WorkspaceRecord, projects: Project[]): Workspace {
  return {
    id: record.id,
    hostId: record.hostId,
    name: record.name,
    vmid: record.vmid,
    ip: record.ip,
    status: record.status,
    agentClis: record.agentClis,
    cores: record.cores,
    memoryMb: record.memoryMb,
    diskGb: record.diskGb,
    hasGithubToken: record.githubToken !== null,
    username: record.username,
    hasSshKey: record.sshPublicKey !== null,
    hasPassword: record.hasPassword,
    error: record.error,
    projects,
    createdAt: record.createdAt,
  };
}

async function waitForIp(proxmox: ProxmoxClient, vmid: number) {
  const deadline = Date.now() + 300_000;
  while (Date.now() < deadline) {
    const ip = await proxmox.findIpv4(vmid).catch(() => undefined);
    if (ip) return ip;
    await sleep(5000);
  }
  throw new Error("No IP after 5 min. Check the VM console in Proxmox for cloud-init errors.");
}

class WorkspaceService {
  private readonly activeCommandCounts = new Map<string, number>();

  async list() {
    const records = await workspaceRepository.list();
    return Promise.all(
      records.map(async (record) => toWorkspaceResponse(record, await projectService.listByWorkspace(record.id))),
    );
  }

  async get(workspaceId: string) {
    const record = await this.getRecord(workspaceId);

    return toWorkspaceResponse(record, await projectService.listByWorkspace(record.id));
  }

  async runCommand(
    workspaceId: string,
    input: {
      command: string;
      projectName?: string;
      workingDirectory?: string;
      timeoutSeconds?: number;
      actorLabel?: string;
    },
  ): Promise<WorkspaceCommandResult> {
    const workspace = await this.getRecord(workspaceId);
    if (workspace.status !== "running" || workspace.vmid === null) {
      throw new ConflictError("The workspace VM is not running yet");
    }
    if (input.projectName && input.workingDirectory) {
      throw new InvalidInputError("Specify either projectName or workingDirectory, not both");
    }
    let workingDirectory = `/home/${workspace.username}`;
    let projectId: string | null = null;
    if (input.projectName) {
      const project = await projectRepository.findByName(workspaceId, input.projectName);
      if (!project) throw new NotFoundError(`Project "${input.projectName}" not found in this workspace`);
      workingDirectory = `/home/${workspace.username}/projects/${project.name}`;
      projectId = project.id;
    } else if (input.workingDirectory) {
      if (/[\0\r\n]/.test(input.workingDirectory)) throw new InvalidInputError("Working directory must be on one line without NUL characters");
      workingDirectory = input.workingDirectory;
    }
    const activeCount = this.activeCommandCounts.get(workspaceId) ?? 0;
    if (activeCount >= 2) throw new ConflictError("Too many concurrent commands running on this workspace");
    const requestedTimeout = input.timeoutSeconds ?? 30;
    const timeoutSeconds = Number.isInteger(requestedTimeout) ? Math.min(120, Math.max(1, requestedTimeout)) : 30;
    const vmid = workspace.vmid;
    this.activeCommandCounts.set(workspaceId, activeCount + 1);
    const startedAt = Date.now();
    try {
      const proxmox = await hostService.getProxmoxClient(workspace.hostId);
      const vm = await proxmox.findVm(vmid);
      if (!vm) throw new ConflictError(`VM ${vmid} does not exist`);
      if (vm.name !== workspace.name) {
        throw new ConflictError(`VM ${vmid} no longer belongs to workspace "${workspace.name}"`);
      }
      const innerScript = `cd -- ${quoteForShell(workingDirectory)} || exit 1\n${input.command}`;
      const result = await proxmox.runInGuest(
        vmid,
        ["timeout", "--kill-after=5s", `${timeoutSeconds}s`, "sudo", "-iu", workspace.username, "bash", "-lc", innerScript],
        { timeoutMilliseconds: (timeoutSeconds + 15) * 1000 },
      );
      const durationSeconds = ((Date.now() - startedAt) / 1000).toFixed(1);
      const timedOut = result.exitCode === 124 || result.exitCode === 137;
      await eventService.record(workspaceId, projectId, {
        type: "log",
        message: `${input.actorLabel ?? "MCP"} ran a workspace command (exit ${result.exitCode}, ${durationSeconds}s${timedOut ? ", timed out" : ""})`,
      });
      const maxOutputChars = 16_000;
      const truncated = result.stdout.length > maxOutputChars || result.stderr.length > maxOutputChars;
      return {
        exitCode: result.exitCode,
        stdout: result.stdout.slice(-maxOutputChars),
        stderr: result.stderr.slice(-maxOutputChars),
        truncated,
        timedOut,
        workingDirectory,
      };
    } finally {
      const remaining = (this.activeCommandCounts.get(workspaceId) ?? 1) - 1;
      if (remaining <= 0) this.activeCommandCounts.delete(workspaceId);
      else this.activeCommandCounts.set(workspaceId, remaining);
    }
  }

  async create(input: CreateWorkspaceInput) {
    const { firstProjectRepoUrl, githubToken, sshPublicKey, password, ...fields } = input;
    if (reservedUsernames.has(fields.username)) {
      throw new InvalidInputError("That username is taken by the system. Pick another one.");
    }
    if (!sshPublicKey && !password) throw new InvalidInputError("Add an SSH public key, a password, or both.");
    const host = await hostService.findHostRecord(fields.hostId);
    if (!host) throw new InvalidInputError("Host not found. Add a Proxmox host first.");
    if (host.templateStatus !== "ready") {
      throw new InvalidInputError(`Template ${host.templateVmid} is not ready. Prepare the host first.`);
    }
    const record = await workspaceRepository.create({
      ...fields,
      id: crypto.randomUUID(),
      vmid: null,
      ip: null,
      status: "cloning_vm",
      githubToken: githubToken ? encrypt(githubToken) : null,
      sshPublicKey: sshPublicKey ?? null,
      hasPassword: password !== undefined,
      error: null,
      createdAt: new Date().toISOString(),
    });
    void this.runSetup(record.id, firstProjectRepoUrl, password);
    return toWorkspaceResponse(record, await projectService.listByWorkspace(record.id));
  }

  async delete(workspaceId: string) {
    const record = await this.getRecord(workspaceId);
    if (busyStatuses.includes(record.status)) {
      throw new ConflictError("Wait for the current setup step to finish, then delete");
    }
    void this.runDelete(record.id);
  }

  async failInterruptedSetups() {
    for (const record of await workspaceRepository.listByStatuses(busyStatuses)) {
      await this.setStatus(record.id, "failed", "Server restarted during setup");
    }
  }

  private async getRecord(workspaceId: string) {
    const record = await workspaceRepository.findById(workspaceId);
    if (!record) throw new NotFoundError("Workspace not found");
    return record;
  }

  private async setStatus(workspaceId: string, status: WorkspaceStatus, error: string | null = null) {
    await workspaceRepository.update(workspaceId, { status, error });
    await eventService.record(workspaceId, null, { type: "status", status });
    if (error) await eventService.record(workspaceId, null, { type: "error", message: error });
  }

  private log(workspaceId: string, message: string) {
    return eventService.record(workspaceId, null, { type: "log", message });
  }

  private async runSetup(workspaceId: string, firstProjectRepoUrl?: string, password?: string) {
    const redactPassword = (text: string) => (password ? text.replaceAll(password, "***") : text);
    try {
      const workspace = await this.getRecord(workspaceId);
      const host = await hostService.findHostRecord(workspace.hostId);
      if (!host) throw new Error("Host was deleted");
      const proxmox = await hostService.getProxmoxClient(workspace.hostId);

      await this.setStatus(workspaceId, "cloning_vm");
      const vmid = await proxmox.getNextVmid();
      await workspaceRepository.update(workspaceId, { vmid });
      await proxmox.cloneVm(host.templateVmid, vmid, workspace.name);
      await this.log(workspaceId, `Cloned template ${host.templateVmid} to VM ${vmid}`);

      await this.setStatus(workspaceId, "configuring_vm");
      const seedIso = await buildSeedIso({
        instanceId: `workspace-${workspace.id}`,
        hostname: workspace.name,
        username: workspace.username,
        sshPublicKey: workspace.sshPublicKey,
        hasPassword: password !== undefined,
      });
      await proxmox.uploadIso(isoStorage, seedIsoFilename(vmid), seedIso);
      await this.log(workspaceId, "Prepared first-boot config");
      await proxmox.configureVm(vmid, {
        cores: workspace.cores,
        // Claude Code and Vite's native binaries crash with "Illegal instruction" on the default x86-64-v2-AES CPU.
        cpu: "host",
        memory: workspace.memoryMb,
        ide2: `${isoStorage}:iso/${seedIsoFilename(vmid)},media=cdrom`,
        net0: `virtio,bridge=${host.bridge}`,
      });
      await proxmox.resizeDisk(vmid, "scsi0", `${workspace.diskGb}G`);
      const memoryGigabytes = Number((workspace.memoryMb / 1024).toFixed(1));
      await this.log(workspaceId, `Set ${workspace.cores} vCPU, ${memoryGigabytes} GB RAM, ${workspace.diskGb} GB disk`);

      await this.setStatus(workspaceId, "starting");
      await proxmox.startVm(vmid);
      await this.log(workspaceId, "Booting, waiting for IP");
      const ip = await waitForIp(proxmox, vmid);
      await workspaceRepository.update(workspaceId, { ip });
      await this.log(workspaceId, `IP ${ip}`);

      await this.setStatus(workspaceId, "installing_tools");
      const runRecorded = async (command: string) => {
        const result = await proxmox.runInGuest(vmid, ["bash", "-c", command]);
        await eventService.recordCommand(workspaceId, null, command, result);
        return result;
      };
      await runRecorded("cloud-init status --wait || true");
      const user = quoteForShell(workspace.username);
      if (password) {
        const chpasswdResult = await proxmox.runInGuest(vmid, ["chpasswd"], { input: `${workspace.username}:${password}\n` });
        if (chpasswdResult.exitCode !== 0) {
          throw new Error(`chpasswd failed: ${redactPassword(chpasswdResult.stderr).trim().slice(-500)}`);
        }
        await this.log(workspaceId, `Set the password for ${workspace.username}`);
        // Ubuntu cloud images ship 60-cloudimg-settings.conf with PasswordAuthentication no; sshd keeps the first value it reads.
        const allowPasswordSignIn = `printf 'PasswordAuthentication yes\\nKbdInteractiveAuthentication no\\n' > /etc/ssh/sshd_config.d/10-codekudevb0x.conf && systemctl try-reload-or-restart ssh`;
        if ((await runRecorded(allowPasswordSignIn)).exitCode !== 0) {
          throw new Error(`Setup command failed: ${allowPasswordSignIn}`);
        }
        const passwordStatus = await runRecorded(`passwd -S ${user}`);
        if (passwordStatus.stdout.trim().split(/\s+/)[1] !== "P") throw new Error("Could not set the password inside the VM");
      }
      for (const command of requiredSetupCommands(workspace.username)) {
        const result = await runRecorded(command);
        if (result.exitCode !== 0) throw new Error(`Setup command failed: ${command}`);
      }
      if ((await runRecorded(`usermod -aG docker ${user}`)).exitCode !== 0) {
        await eventService.record(workspaceId, null, {
          type: "error",
          message: `Could not add ${workspace.username} to the docker group. Is Docker installed in the template?`,
        });
      }
      for (const cli of workspace.agentClis) {
        const installCommand = agentCliInstallCommands[cli];
        if (!installCommand) continue;
        const result = await runRecorded(`sudo -iu ${user} bash -lc ${quoteForShell(installCommand)}`);
        if (result.exitCode !== 0) {
          await eventService.record(workspaceId, null, { type: "error", message: `Installing ${cli} failed` });
        }
      }

      await this.setStatus(workspaceId, "running");
      if (firstProjectRepoUrl) await this.addFirstProject(workspaceId, firstProjectRepoUrl);
    } catch (error) {
      if (await workspaceRepository.findById(workspaceId)) {
        await this.setStatus(workspaceId, "failed", redactPassword(toErrorMessage(error)));
      }
    }
  }

  private async addFirstProject(workspaceId: string, repoUrl: string) {
    try {
      await projectService.create(workspaceId, { repoUrl });
    } catch (error) {
      if (!(error instanceof InvalidInputError)) throw error;
      await eventService.record(workspaceId, null, { type: "error", message: error.message });
    }
  }

  private async runDelete(workspaceId: string) {
    try {
      const workspace = await this.getRecord(workspaceId);
      await this.setStatus(workspaceId, "deleting");
      if (workspace.vmid !== null) await this.deleteVm(workspace, workspace.vmid);
      await this.log(workspaceId, "Workspace deleted");
      await eventService.deleteByWorkspace(workspaceId);
      await projectService.deleteByWorkspace(workspaceId);
      await workspaceRepository.delete(workspaceId);
    } catch (error) {
      if (await workspaceRepository.findById(workspaceId)) {
        await this.setStatus(workspaceId, "failed", `Delete failed: ${toErrorMessage(error)}`);
      }
    }
  }

  private async deleteVm(workspace: WorkspaceRecord, vmid: number) {
    const proxmox = await hostService.getProxmoxClient(workspace.hostId);
    // Proxmox reuses VM IDs, so only touch the VM and its seed ISO if the VM still carries this workspace's name.
    const vm = await proxmox.findVm(vmid);
    if (!vm) {
      await this.log(workspace.id, `VM ${vmid} does not exist; removing the workspace only`);
      return;
    }
    if (vm.name !== workspace.name) {
      await this.log(workspace.id, `VM ${vmid} now belongs to "${vm.name ?? "another VM"}"; leaving it and its seed ISO alone`);
      return;
    }
    await proxmox.stopVm(vmid).catch((error: unknown) => this.log(workspace.id, `Stop skipped: ${toErrorMessage(error)}`));
    await proxmox.destroyVm(vmid).catch(async (error: unknown) => {
      if (!toErrorMessage(error).includes("does not exist")) throw error;
      await this.log(workspace.id, `VM ${vmid} already gone: ${toErrorMessage(error)}`);
    });
    await proxmox
      .deleteVolume(isoStorage, `${isoStorage}:iso/${seedIsoFilename(vmid)}`)
      .catch((error: unknown) => this.log(workspace.id, `Seed ISO not removed: ${toErrorMessage(error)}`));
  }
}

export const workspaceService = new WorkspaceService();
