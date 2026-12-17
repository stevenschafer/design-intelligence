import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { PACKAGE_ROOT, SKILL_TEMPLATE_DIR, STARTER_PACK_DIR } from "../config.js";
import { loadPack, renderSkillMarkdown, renderVisualAnchorsMarkdown } from "../pack.js";
import type { ModelProfileName, PackConfig, ProviderName } from "../types.js";
import { sanitizeSlug } from "../utils.js";

export type SkillHost = "agents" | "claude" | "gemini";

const HOST_PATHS: Record<SkillHost, string> = {
  agents: ".agents/skills/design-intelligence",
  claude: ".claude/skills/design-intelligence",
  gemini: ".gemini/skills/design-intelligence",
};

const PACK_GITIGNORE = `# Transient Design Intelligence artifacts (keep pack.json, taste-rules.md, anchors/, rubric.json, preferences/, journal/, proposals/ tracked)
runs/
captures/
sketches/
exports/
*.log
.DS_Store
`;

function writeSkillIntoDir(packDir: string, destDir: string): string[] {
  const pack = loadPack(packDir);
  const refsDir = join(destDir, "references");
  mkdirSync(refsDir, { recursive: true });

  const skillPath = join(destDir, "SKILL.md");
  writeFileSync(skillPath, renderSkillMarkdown(pack), "utf8");

  const rulesPath = join(refsDir, "taste-rules.md");
  const rulesText = pack.tasteRulesMarkdown.trim() || "# Taste Rules\n\n_No custom rules yet. Run `npx di seed` or `npx di learn`._\n";
  writeFileSync(rulesPath, rulesText + "\n", "utf8");

  const anchorsMdPath = join(refsDir, "visual-anchors.md");
  writeFileSync(anchorsMdPath, renderVisualAnchorsMarkdown(pack, refsDir), "utf8");

  const written = [skillPath, rulesPath, anchorsMdPath];
  if (pack.config.includeCraftFloor) {
    const dest = join(refsDir, "craft-floor.md");
    copyFileSync(join(SKILL_TEMPLATE_DIR, "references/craft-floor.md"), dest);
    written.push(dest);
  }
  if (pack.config.includeMobileFloor) {
    const dest = join(refsDir, "mobile-floor.md");
    copyFileSync(join(SKILL_TEMPLATE_DIR, "references/mobile-floor.md"), dest);
    written.push(dest);
  }
  return written;
}

export function syncInstalledSkills(packDir: string, extraTargets: string[] = []): string[] {
  const absPack = resolve(packDir);
  const projectRoot = absPack.endsWith(".design-intelligence") ? dirname(absPack) : absPack;
  const targets = new Set<string>(extraTargets.map((t) => resolve(t)));

  for (const rel of Object.values(HOST_PATHS)) {
    const candidate = join(projectRoot, rel);
    if (existsSync(candidate)) targets.add(candidate);
  }
  const pluginSkill = join(projectRoot, ".agents/plugins/design-intelligence/skills/design-intelligence");
  if (existsSync(join(projectRoot, ".agents/plugins/design-intelligence"))) {
    targets.add(pluginSkill);
  }

  const allWritten: string[] = [];
  for (const t of targets) {
    allWritten.push(...writeSkillIntoDir(absPack, t));
  }
  return allWritten;
}

export interface InitOptions {
  targetDir: string;
  packName?: string;
  description?: string;
  profile?: ModelProfileName;
  provider?: ProviderName;
  extendsRef?: string[];
  hosts?: SkillHost[];
  includePlugin?: boolean;
  fromPack?: string;
  force?: boolean;
}

export interface InitResult {
  packDir: string;
  installedSkillDirs: string[];
  pluginDir?: string;
}

export function initProject(opts: InitOptions): InitResult {
  const targetDir = resolve(opts.targetDir);
  mkdirSync(targetDir, { recursive: true });
  const packDir = join(targetDir, ".design-intelligence");

  if (existsSync(join(packDir, "pack.json")) && !opts.force) {
    throw new Error(`${packDir} already exists. Pass --force to overwrite or run \`npx di sync\` to refresh installed skills.`);
  }

  const sourcePack = opts.fromPack ? resolve(opts.fromPack) : STARTER_PACK_DIR;
  if (!existsSync(join(sourcePack, "pack.json"))) {
    throw new Error(`Source pack missing pack.json: ${sourcePack}`);
  }

  cpSync(sourcePack, packDir, { recursive: true, force: true });
  for (const sub of ["anchors/good", "anchors/avoid", "preferences", "journal", "proposals"]) {
    mkdirSync(join(packDir, sub), { recursive: true });
  }

  const cfgPath = join(packDir, "pack.json");
  const cfg = JSON.parse(readFileSync(cfgPath, "utf8")) as PackConfig;
  cfg.name = opts.packName?.trim() || sanitizeSlug(basename(targetDir), "project-taste");
  if (opts.description?.trim()) cfg.description = opts.description.trim();
  if (opts.profile) cfg.profile = opts.profile;
  if (opts.provider) cfg.provider = opts.provider;
  if (opts.extendsRef && opts.extendsRef.length > 0) cfg.extends = opts.extendsRef;
  writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + "\n", "utf8");

  writeFileSync(join(packDir, ".gitignore"), PACK_GITIGNORE, "utf8");
  const diIgnoreExample = join(PACKAGE_ROOT, ".diignore.example");
  const diIgnoreDest = join(packDir, ".diignore");
  if (existsSync(diIgnoreExample) && !existsSync(diIgnoreDest)) {
    copyFileSync(diIgnoreExample, diIgnoreDest);
  }

  const hosts = opts.hosts && opts.hosts.length > 0 ? opts.hosts : (["agents", "claude", "gemini"] as SkillHost[]);
  const installedSkillDirs: string[] = [];
  for (const h of hosts) {
    const dest = join(targetDir, HOST_PATHS[h]);
    writeSkillIntoDir(packDir, dest);
    installedSkillDirs.push(dest);
  }

  let pluginDir: string | undefined;
  if (opts.includePlugin) {
    pluginDir = join(targetDir, ".agents/plugins/design-intelligence");
    mkdirSync(join(pluginDir, "rules"), { recursive: true });
    writeFileSync(
      join(pluginDir, "plugin.json"),
      JSON.stringify({ name: "design-intelligence" }, null, 2) + "\n",
      "utf8"
    );
    writeFileSync(
      join(pluginDir, "rules/AGENTS.md"),
      `For all UI/UX design, frontend markup/styling, and design review tasks, activate and follow the \`design-intelligence\` skill bundled in this plugin.\n`,
      "utf8"
    );
    const pSkill = join(pluginDir, "skills/design-intelligence");
    writeSkillIntoDir(packDir, pSkill);
    installedSkillDirs.push(pSkill);
  }

  return { packDir, installedSkillDirs, pluginDir };
}
