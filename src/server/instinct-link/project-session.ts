import { realpath, stat } from 'node:fs/promises';
import nodePath from 'node:path';
import type { Approver } from '../../ports/instinct-link.ts';
import { ProjectFileError, createProjectFiles, type ProjectFiles } from './project-files.ts';

/**
 * One folder, shared on purpose. The share is written beside the link's own state so a restart, a
 * patch or a switch back to Lume's model does not make the user share the same folder again. It
 * ends when the user closes the share, which also removes the record: closing is the way to end it
 * for good.
 */
export interface SharedProject {
  name: string;
  path: string;
  since: number;
}

/** Where the share is kept between runs. */
export interface SharedFolderStore {
  read(): { path: string; since: number } | undefined;
  write(shared: SharedProject): void;
  clear(): void;
}

export interface ProjectSession {
  open(raw: string): Promise<SharedProject>;
  close(): void;
  state(): SharedProject | null;
  /** The folder offered in the UI, when one was configured at startup. */
  suggested(): string | null;
  files(): ProjectFiles;
}

export async function createProjectSession(options: {
  approve: Approver;
  suggested?: string;
  now?: () => number;
  makeFiles?: (root: string, approve: Approver) => Promise<ProjectFiles>;
  store?: SharedFolderStore;
}): Promise<ProjectSession> {
  const makeFiles =
    options.makeFiles ??
    ((root: string, approve: Approver) => createProjectFiles({ root, approve }));
  const now = options.now ?? (() => Date.now());
  let current: { shared: SharedProject; files: ProjectFiles } | undefined;

  async function open(raw: string, since?: number): Promise<SharedProject> {
    const wanted = raw.trim();
    if (!wanted || wanted.includes('\0') || wanted.length > 4096)
      throw new ProjectFileError('Name the folder to share.');
    if (!nodePath.isAbsolute(wanted))
      throw new ProjectFileError('The folder must be an absolute path, such as /home/you/project.');
    const path = await realpath(wanted).catch(() => {
      throw new ProjectFileError(`${wanted} does not exist.`);
    });
    const info = await stat(path).catch(() => undefined);
    if (!info?.isDirectory()) throw new ProjectFileError(`${wanted} is not a folder.`);
    if (nodePath.dirname(path) === path)
      throw new ProjectFileError('Sharing a whole drive is refused. Choose a folder inside it.');
    const files = await makeFiles(path, options.approve);
    current = { shared: { name: nodePath.basename(path), path, since: since ?? now() }, files };
    options.store?.write(current.shared);
    return current.shared;
  }

  /* A folder shared before this run is opened again on the same terms as one shared now. A record
     whose folder has moved or gone is dropped instead of being kept as a share that cannot work. */
  const saved = options.store?.read();
  if (saved) {
    try {
      await open(saved.path, saved.since);
    } catch {
      options.store?.clear();
    }
  }

  return {
    open,
    close() {
      current = undefined;
      options.store?.clear();
    },
    state: () => current?.shared ?? null,
    suggested: () => options.suggested ?? null,
    files() {
      if (!current)
        throw new ProjectFileError(
          'No folder is shared with Instinct right now. Share a folder in the chat first.',
        );
      return current.files;
    },
  };
}

/** The link reads, edits and runs through whatever folder is shared at that moment. */
export function sessionFiles(session: ProjectSession): ProjectFiles {
  return {
    read: (path) => session.files().read(path),
    edit: (path, edits, signal) => session.files().edit(path, edits, signal),
    run: (command, signal) => session.files().run(command, signal),
    file: (path, signal) => session.files().file(path, signal),
  };
}
