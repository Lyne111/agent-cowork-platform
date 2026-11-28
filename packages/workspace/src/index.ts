export { WorkspaceError, containsPath, resolveCanonicalPath } from './paths.js';
export { inspectProject, createTaskWorkspace } from './git.js';
export type { ProjectInspection, TaskWorkspace } from './git.js';
export { captureArtifact, verifyArtifact, readArtifactFile } from './artifacts.js';
export type { ArtifactCapture, ArtifactInput, ManifestEntry } from './artifacts.js';
