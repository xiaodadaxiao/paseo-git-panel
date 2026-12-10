import type { FileChange } from "../../shared/contracts";

/**
 * 目录树节点结构
 */
export interface FileTreeFolder {
  /** 目录展示名称（单子目录链自动压缩为 "src/components"） */
  name: string;
  /** 相对于仓库根目录的完整目录路径 */
  path: string;
  /** 子目录列表 */
  folders: FileTreeFolder[];
  /** 直接挂在本目录下的文件变更条目 */
  files: FileChange[];
}

/**
 * 扁平化后的可渲染文件树行结构
 */
export type FlatTreeRow =
  | {
      /** 行类型：目录行 */
      kind: "folder";
      /** 唯一键 */
      key: string;
      /** 缩进层级（0-based） */
      depth: number;
      /** 目录节点对象 */
      folder: FileTreeFolder;
      /** 该目录下递归包含的全部文件 */
      allFiles: FileChange[];
      /** 是否折叠 */
      collapsed: boolean;
    }
  | {
      /** 行类型：文件行 */
      kind: "file";
      /** 唯一键 */
      key: string;
      /** 缩进层级 */
      depth: number;
      /** 文件名 */
      name: string;
      /** 文件变更条目 */
      file: FileChange;
    };

/**
 * 自然字母序比较器（与 VS Code 资源树排序一致）
 */
function compareNames(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
}

/**
 * 提取路径最后一段文件名（自动去掉末尾斜杠以兼容目录条目）
 */
export function getBaseName(filePath: string): string {
  const normalized = filePath.endsWith("/") ? filePath.slice(0, -1) : filePath;
  const idx = normalized.lastIndexOf("/");
  return idx === -1 ? normalized : normalized.slice(idx + 1);
}

/**
 * 提取相对于仓库根目录的父目录路径（位于根目录的文件返回空字符串）
 */
export function getDirName(filePath: string): string {
  const normalized = filePath.endsWith("/") ? filePath.slice(0, -1) : filePath;
  const idx = normalized.lastIndexOf("/");
  return idx <= 0 ? "" : normalized.slice(0, idx);
}

/**
 * 按 VS Code Source Control 列表视图规则对变更文件自然排序（按路径字母序，同目录文件自然聚拢）
 */
export function sortFileChangesForList(files: readonly FileChange[]): FileChange[] {
  return [...files].sort((a, b) => compareNames(a.path, b.path));
}

/**
 * 递归合并单一子目录链并对子目录与文件排序
 */
function compactAndSortFolder(folder: FileTreeFolder): FileTreeFolder {
  const compactedFolders = folder.folders
    .map(compactAndSortFolder)
    .map((child) => {
      if (child.folders.length === 1 && child.files.length === 0) {
        const only = child.folders[0];
        return {
          ...only,
          name: `${child.name}/${only.name}`,
        };
      }
      return child;
    })
    .sort((a, b) => compareNames(a.name, b.name));

  const sortedFiles = [...folder.files].sort((a, b) => compareNames(getBaseName(a.path), getBaseName(b.path)));
  return {
    ...folder,
    folders: compactedFolders,
    files: sortedFiles,
  };
}

/**
 * 将平铺的 FileChange 数组构建为 VS Code 风格紧凑目录树
 */
export function buildFileTree(files: readonly FileChange[]): FileTreeFolder {
  const root: FileTreeFolder = { name: "", path: "", folders: [], files: [] };
  const folderIndex = new Map<string, FileTreeFolder>();

  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    const segments = file.path.split("/");
    let current = root;
    for (let s = 0; s < segments.length - 1; s++) {
      const seg = segments[s];
      const nextPath = current.path ? `${current.path}/${seg}` : seg;
      let child = folderIndex.get(nextPath);
      if (!child) {
        child = { name: seg, path: nextPath, folders: [], files: [] };
        folderIndex.set(nextPath, child);
        current.folders.push(child);
      }
      current = child;
    }
    current.files.push(file);
  }

  return compactAndSortFolder(root);
}

/**
 * 递归收集目录下的所有文件变更条目
 */
export function collectFolderFiles(folder: FileTreeFolder): FileChange[] {
  const result: FileChange[] = [];
  for (let i = 0; i < folder.folders.length; i++) {
    result.push(...collectFolderFiles(folder.folders[i]));
  }
  result.push(...folder.files);
  return result;
}

/**
 * 将目录树按当前折叠状态展开为扁平渲染行数组
 */
export function flattenFileTree(
  root: FileTreeFolder,
  collapsedPaths: ReadonlySet<string>,
  keyPrefix: string,
): FlatTreeRow[] {
  const rows: FlatTreeRow[] = [];

  const visit = (folder: FileTreeFolder, depth: number) => {
    for (let i = 0; i < folder.folders.length; i++) {
      const sub = folder.folders[i];
      const collapsed = collapsedPaths.has(sub.path);
      rows.push({
        kind: "folder",
        key: `${keyPrefix}:d:${sub.path}`,
        depth,
        folder: sub,
        allFiles: collectFolderFiles(sub),
        collapsed,
      });
      if (!collapsed) {
        visit(sub, depth + 1);
      }
    }
    for (let i = 0; i < folder.files.length; i++) {
      const file = folder.files[i];
      rows.push({
        kind: "file",
        key: `${keyPrefix}:f:${file.path}:${file.status}`,
        depth,
        name: getBaseName(file.path),
        file,
      });
    }
  };

  visit(root, 0);
  return rows;
}
