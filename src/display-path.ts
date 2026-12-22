// Compact only the user's actual home prefix, never a matching directory elsewhere.
export function displayPath(path: string, home: string) {
  if (!home) return path;
  if (path === home) return '~';
  return path.startsWith(home + '/') ? '~' + path.slice(home.length) : path;
}

let shownHome = '';
/** Follows the snapshot, like the hidden emails, before the app redraws its state. */
export const setShownHome = (home: string) => { shownHome = home; };

/** Compacts the paths inside a longer message. A quoted one belongs to a command, where ~ would not expand, unless a system error names it. */
export const displayPaths = (text: string) => shownHome ? text.replaceAll(shownHome, (home, at: number) => {
  const before = text.slice(text.lastIndexOf('\n', at) + 1, at), after = text[at + home.length] ?? ' ';
  return /(?:^|[\s(（：‘“])$|\bE[A-Z0-9]+: .*'$/.test(before) && /[/\s)）’”']/.test(after) ? '~' : home;
}) : text;

// Preserve both ends of a long folder name and, when necessary, the
// characters that differ in the middle. Only the label is abbreviated.
function compactLabels(values: string[]) {
  const labels = new Map<string, string>();
  const long = new Map<string, string[]>();
  const reserved = new Set(values);
  let segmenter: Intl.Segmenter | undefined;
  for (const value of reserved) {
    if (value.length <= 32) continue;
    segmenter ??= new Intl.Segmenter();
    const parts = Array.from(segmenter.segment(value), piece => piece.segment);
    if (parts.length > 32) long.set(value, parts);
  }
  for (const [value, parts] of long) {
    const head = parts.slice(0, 12).join(''), tail = parts.slice(-12).join('');
    let pivot = 0;
    for (const [other, peer] of long) {
      if (other === value || !other.startsWith(head) || !other.endsWith(tail)) continue;
      let i = 0;
      while (i < parts.length && parts[i] === peer[i]) i++;
      pivot = Math.max(pivot, i);
    }
    const start = Math.max(8, Math.min(pivot - 8, parts.length - 20));
    const label = pivot
      ? parts.slice(0, 8).join('') + '…' + parts.slice(start, start + 12).join('') + '…' + parts.slice(-8).join('')
      : head + '…' + tail;
    // An actual ellipsis can be part of a file name.
    if (!reserved.has(label)) {
      labels.set(value, label);
      reserved.add(label);
    }
  }
  return labels;
}

// Show just enough parent folders to distinguish matching project names.
// Selection and removal always use the unmodified path.
export function projectChoices(projects: readonly { cwd: string }[], home: string) {
  const paths = projects.map(({ cwd }) => ({ cwd, parts: (cwd === home ? cwd : displayPath(cwd, home)).split('/') }));
  const choices = paths.map(({ cwd, parts }) => {
    let depth = 0;
    for (const other of paths) {
      if (cwd === other.cwd) continue;
      let common = 0;
      while (common < parts.length && parts.at(-1 - common) === other.parts.at(-1 - common)) common++;
      depth = Math.max(depth, common);
    }
    const parent = depth ? parts.slice(-1 - depth, -1).join('/') || '/' : undefined;
    return { cwd, name: parts.at(-1) || '/', parent };
  });
  // The full path is already shown underneath. Omit a long common suffix
  // only where the distinguishing parent would still be unique.
  const folders = choices.map(choice => {
    const { name, parent } = choice;
    if (!parent || parent.length <= 24) return choice;
    let split = parent.indexOf('/');
    for (const other of choices) {
      if (other === choice || other.name !== name) continue;
      while (split >= 0 && other.parent?.startsWith(parent.slice(0, split + 1))) split = parent.indexOf('/', split + 1);
    }
    return split < 0 ? choice : { ...choice, parent: parent.slice(0, split + 1) + '…' };
  });
  if (folders.every(({ name, parent }) => name.length <= 32 && (!parent || parent.length <= 32))) return folders;
  const labels = compactLabels(folders.flatMap(({ name, parent }) => parent ? [name, parent] : [name]));
  return folders.map(({ cwd, name, parent }) => ({
    cwd, name: labels.get(name) ?? name, parent: parent && (labels.get(parent) ?? parent),
  }));
}
