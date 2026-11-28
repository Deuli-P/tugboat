// Assistant SSH : construit / relit une commande `ssh` à partir de champs
// structurés. Aucun mot de passe n'est stocké : l'authentification passe par
// une clé (ssh-agent, ~/.ssh/config, ou `-i <clé>`).

export type SshTarget = {
  host: string;
  user: string;
  port: string;
  identityFile: string;
  jumpHost: string;
};

export const EMPTY_SSH: SshTarget = {
  host: "",
  user: "",
  port: "",
  identityFile: "",
  jumpHost: "",
};

// Hôte : nom DNS, IPv4, IPv6 (éventuellement entre crochets) ou alias de
// ~/.ssh/config. On refuse tout ce qui pourrait être interprété comme une
// option (`-oProxyCommand=…`) ou contenir des espaces / caractères de shell.
const HOST_RE = /^(\[[0-9a-fA-F:.%]+\]|[a-zA-Z0-9_][a-zA-Z0-9._:%-]*)$/;
const USER_RE = /^[a-zA-Z0-9_][a-zA-Z0-9._-]*$/;
const JUMP_RE = /^([a-zA-Z0-9_][a-zA-Z0-9._-]*@)?(\[[0-9a-fA-F:.%]+\]|[a-zA-Z0-9_][a-zA-Z0-9._%-]*)(:\d{1,5})?(,([a-zA-Z0-9_][a-zA-Z0-9._-]*@)?(\[[0-9a-fA-F:.%]+\]|[a-zA-Z0-9_][a-zA-Z0-9._%-]*)(:\d{1,5})?)*$/;

export function validateSsh(t: SshTarget): string | null {
  if (!t.host.trim()) return "L'hôte est obligatoire.";
  if (!HOST_RE.test(t.host.trim())) return "Hôte invalide.";
  if (t.user.trim() && !USER_RE.test(t.user.trim())) return "Utilisateur invalide.";
  if (t.port.trim()) {
    const n = Number(t.port.trim());
    if (!Number.isInteger(n) || n < 1 || n > 65535) return "Port invalide (1-65535).";
  }
  if (t.jumpHost.trim() && !JUMP_RE.test(t.jumpHost.trim())) {
    return "Hôte de rebond invalide (format user@hote:port).";
  }
  if (t.identityFile.trim().startsWith("-")) return "Chemin de clé invalide.";
  return null;
}

/** Tokens de la commande : ["ssh", "-p", "2222", …, "user@host"]. */
export function buildSshTokens(t: SshTarget): string[] {
  const tokens = ["ssh"];
  const port = t.port.trim();
  if (port && port !== "22") tokens.push("-p", port);
  const key = t.identityFile.trim();
  if (key) tokens.push("-i", key);
  const jump = t.jumpHost.trim();
  if (jump) tokens.push("-J", jump);
  const user = t.user.trim();
  const host = t.host.trim();
  tokens.push(user ? `${user}@${host}` : host);
  return tokens;
}

/**
 * Relit une commande ssh simple (celle produite par `buildSshTokens`) pour
 * pré-remplir l'assistant en édition. Renvoie null si la commande n'est pas
 * un ssh ou contient des options que l'assistant ne sait pas représenter.
 */
export function parseSshTokens(tokens: string[]): SshTarget | null {
  if (tokens.length < 2) return null;
  const bin = tokens[0].replace(/\\/g, "/").split("/").pop()?.toLowerCase();
  if (bin !== "ssh" && bin !== "ssh.exe") return null;
  const t: SshTarget = { ...EMPTY_SSH };
  let dest: string | null = null;
  for (let i = 1; i < tokens.length; i++) {
    const tok = tokens[i];
    const next = tokens[i + 1];
    if (tok === "-p" && next) {
      t.port = next;
      i++;
    } else if (tok === "-i" && next) {
      t.identityFile = next;
      i++;
    } else if (tok === "-J" && next) {
      t.jumpHost = next;
      i++;
    } else if (!tok.startsWith("-") && dest === null) {
      dest = tok;
    } else {
      return null;
    }
  }
  if (!dest) return null;
  const at = dest.lastIndexOf("@");
  if (at >= 0) {
    t.user = dest.slice(0, at);
    t.host = dest.slice(at + 1);
  } else {
    t.host = dest;
  }
  return t;
}
