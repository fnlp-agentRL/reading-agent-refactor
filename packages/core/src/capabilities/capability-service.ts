import { FileSystemSkillCatalog, type SkillCatalog, type FileSystemSkillCatalogOptions, type SkillSummary } from "./skill-catalog.js";
import { FileSystemToolCatalog, type ToolCatalog, type FileSystemToolCatalogOptions, type ToolSummary } from "./tool-catalog.js";
export interface AgentCapabilityProfile { agentId: string; toolNames?: string[]; skillNames?: string[]; toolRoots?: string[]; skillRoots?: string[] }
export interface CapabilityServiceOptions {
  profiles?: AgentCapabilityProfile[]; skillCatalog?: SkillCatalog; toolCatalog?: ToolCatalog;
  skillRegistry?: FileSystemSkillCatalogOptions; toolRegistry?: FileSystemToolCatalogOptions;
}
export interface CapabilityService {
  getAgentProfile(id: string): AgentCapabilityProfile | null;
  listSkills(id: string): SkillSummary[];
  listResolvedSkills(id: string): SkillSummary[];
  readSkill(id: string, name: string): ReturnType<SkillCatalog["loadSkill"]>;
  listTools(id: string): ToolSummary[];
  isToolAllowed(id: string, name: string): boolean;
}
const key = (name: string) => name.trim().toLowerCase();
export function createCapabilityService(options: CapabilityServiceOptions = {}): CapabilityService {
  const profiles = new Map((options.profiles ?? []).map(profile => [key(profile.agentId), profile]));
  const profile = (id: string) => profiles.get(key(id));
  // Refresh discovery when a turn lists its tools; reuse that snapshot for
  // allow-list checks. No polling timers or platform-specific discovery.
  const toolSnapshots = new Map<string, ToolCatalog>();
  const skills = (id: string) => options.skillCatalog ?? new FileSystemSkillCatalog({ ...options.skillRegistry, roots: profile(id)?.skillRoots ?? options.skillRegistry?.roots });
  const tools = (id: string, refresh = false): ToolCatalog => {
    if (options.toolCatalog) return options.toolCatalog;
    if (refresh || !toolSnapshots.has(key(id))) toolSnapshots.set(key(id), new FileSystemToolCatalog({ ...options.toolRegistry, roots: profile(id)?.toolRoots ?? options.toolRegistry?.roots }));
    return toolSnapshots.get(key(id))!;
  };
  const allowed = (names: string[] | undefined, name: string) => !names?.length || names.some(item => key(item) === key(name));
  const service: CapabilityService = {
    getAgentProfile: id => profile(id) ?? null,
    listSkills: id => skills(id).listSkills().filter(item => allowed(profile(id)?.skillNames, item.name)),
    listResolvedSkills: id => service.listSkills(id),
    readSkill: (id, name) => allowed(profile(id)?.skillNames, name) ? skills(id).loadSkill(name) : null,
    listTools: id => tools(id, true).listTools().filter(item => allowed(profile(id)?.toolNames, item.name)),
    isToolAllowed: (id, name) => allowed(profile(id)?.toolNames, name) && (!tools(id).listTools().length || tools(id).getTool(name) !== null)
  };
  return service;
}
