import {
  PDFArray,
  PDFDict,
  PDFHexString,
  PDFName,
  PDFNull,
  PDFNumber,
  PDFRawStream,
  PDFRef,
  PDFString,
} from 'pdf-lib';

import type { DocumentPolicyEvidence } from './policy';
import { permitsUnstructuredImageInsertion } from './policy';
import {
  OBJECT_STORE_ANALYSIS_ACCESS,
  type ObjectStore,
} from './object-store';

export type ReadingAnchor = Readonly<{
  id: string;
  role: string;
  label: string;
}>;

export type ImageCapability =
  | Readonly<{ kind: 'plain' }>
  | Readonly<{ kind: 'blocked'; reason: string }>
  | Readonly<{ kind: 'tagged'; anchors: readonly ReadingAnchor[] }>;

export type ImageAccessibility =
  | Readonly<{ kind: 'decorative' }>
  | Readonly<{
      kind: 'meaningful';
      alt: string;
      anchorId: string;
      side: 'before' | 'after';
    }>;

export type ResolvedReadingAnchor = Readonly<{
  pageIndex: number;
  parent: PDFDict;
  parentRef: PDFRef;
  sibling: PDFDict;
  siblingRef: PDFRef;
  siblingIndex: number;
}>;

type StructureNode = {
  readonly dictionary: PDFDict;
  readonly reference: PDFRef | null;
  readonly role: string;
  readonly parent: StructureNode | null;
  readonly children: StructureChild[];
  readonly pageIndices: Set<number>;
  ordinal: number;
};

type StructureChild = Readonly<{
  node: StructureNode;
  index: number;
}>;

type ParentTreeRange = Readonly<{ minimum: number; maximum: number }>;

type ParentTreeExpectation =
  | Readonly<{
      kind: 'array';
      owner: string;
      entries: Map<number, PDFDict>;
    }>
  | Readonly<{
      kind: 'single';
      owner: string;
      entry: PDFDict;
    }>;

type InternalInspection = Readonly<{
  capabilities: readonly ImageCapability[];
  anchors: ReadonlyMap<string, ResolvedReadingAnchor>;
}>;

const SAFE_PARENT_ROLES = new Set([
  'Document',
  'Part',
  'Art',
  'Sect',
  'Div',
  'BlockQuote',
  'Aside',
]);

const SAFE_ANCHOR_ROLES = new Set([
  'Caption',
  'TOC',
  'TOCI',
  'Index',
  'P',
  'H',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'L',
  'LI',
  'Table',
  'Figure',
  'Formula',
]);

const STANDARD_ROLES = new Set([
  ...SAFE_PARENT_ROLES,
  ...SAFE_ANCHOR_ROLES,
  'DocumentFragment',
  'Title',
  'FENote',
  'Sub',
  'Em',
  'Strong',
  'NonStruct',
  'Private',
  'Lbl',
  'LBody',
  'TR',
  'TH',
  'TD',
  'THead',
  'TBody',
  'TFoot',
  'Span',
  'Quote',
  'Note',
  'Reference',
  'BibEntry',
  'Code',
  'Link',
  'Annot',
  'Ruby',
  'RB',
  'RT',
  'RP',
  'Warichu',
  'WT',
  'WP',
  'Form',
]);

const BLOCKED_REASON = 'Tagged structure could not be safely inspected.';

function referenceKey(reference: PDFRef): string {
  return `${reference.objectNumber}:${reference.generationNumber}`;
}

function anchorId(pageIndex: number, parent: PDFRef, sibling: PDFRef): string {
  return `image-anchor-v1:${pageIndex}:${referenceKey(parent)}:${referenceKey(sibling)}`;
}

function fail(): never {
  throw new Error(BLOCKED_REASON);
}

function resolveObject(
  context: ReturnType<ObjectStore[typeof OBJECT_STORE_ANALYSIS_ACCESS]>['document']['context'],
  value: unknown,
): unknown {
  if (value instanceof PDFRef) {
    try {
      return context.lookup(value);
    } catch {
      return fail();
    }
  }
  return value;
}

function getResolved(
  document: ReturnType<ObjectStore[typeof OBJECT_STORE_ANALYSIS_ACCESS]>['document'],
  dictionary: PDFDict,
  key: string,
): unknown | undefined {
  const raw = dictionary.get(PDFName.of(key));
  return raw === undefined ? undefined : resolveObject(document.context, raw);
}

function requiredDictionary(value: unknown): PDFDict {
  return value instanceof PDFDict ? value : fail();
}

function integer(value: unknown): number {
  if (!(value instanceof PDFNumber)) return fail();
  const number = value.asNumber();
  return Number.isSafeInteger(number) && number >= 0 ? number : fail();
}

function name(value: unknown): string {
  if (!(value instanceof PDFName)) return fail();
  return value.decodeText();
}

function pageReference(
  raw: unknown,
  inherited: PDFRef | null,
  pageIndices: ReadonlyMap<string, number>,
): PDFRef | null {
  if (raw === undefined) return inherited;
  if (!(raw instanceof PDFRef) || !pageIndices.has(referenceKey(raw))) return fail();
  return raw;
}

function arrayValues(value: unknown, maximum: number): unknown[] {
  if (!(value instanceof PDFArray)) return fail();
  const values = value.asArray();
  if (values.length > maximum) return fail();
  return values;
}

function anchorLabel(
  document: ReturnType<ObjectStore[typeof OBJECT_STORE_ANALYSIS_ACCESS]>['document'],
  node: StructureNode,
): string {
  const value = getResolved(document, node.dictionary, 'ActualText');
  if (!(value instanceof PDFString) && !(value instanceof PDFHexString)) {
    return `${node.role} ${node.ordinal}`;
  }
  const excerpt = value.decodeText()
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  if (excerpt.length === 0) return `${node.role} ${node.ordinal}`;
  const characters = [...excerpt];
  const suffix = characters.length > 80 ? '…' : '';
  return `${node.role} ${node.ordinal}: ${characters.slice(0, 80).join('')}${suffix}`;
}

class TaggedStructureInspector {
  readonly #document: ReturnType<ObjectStore[typeof OBJECT_STORE_ANALYSIS_ACCESS]>['document'];
  readonly #limits: ReturnType<ObjectStore[typeof OBJECT_STORE_ANALYSIS_ACCESS]>['limits'];
  readonly #pageIndices = new Map<string, number>();
  readonly #pageParentKeys: (number | null)[] = [];
  readonly #parentTree = new Map<number, unknown>();
  readonly #parentTreeNodes = new WeakSet<PDFDict>();
  readonly #structureNodes = new WeakSet<PDFDict>();
  readonly #expectations = new Map<number, ParentTreeExpectation>();
  readonly #structureElements: StructureNode[] = [];
  readonly #resolvedAnchors = new Map<string, ResolvedReadingAnchor>();
  readonly #roleMap: PDFDict | null;
  #visits = 0;
  readonly #maximumVisits: number;

  constructor(store: ObjectStore) {
    const access = store[OBJECT_STORE_ANALYSIS_ACCESS]();
    this.#document = access.document;
    this.#limits = access.limits;
    this.#maximumVisits = Math.max(
      1,
      Math.min(access.limits.maxOperationsPerStream, access.limits.maxObjects * 8),
    );
    const pages = access.document.getPages();
    pages.forEach((page, pageIndex) => {
      this.#pageIndices.set(referenceKey(page.ref), pageIndex);
      const rawKey = page.node.get(PDFName.of('StructParents'));
      if (rawKey === undefined) {
        this.#pageParentKeys.push(null);
        return;
      }
      const key = integer(resolveObject(access.document.context, rawKey));
      if (this.#pageParentKeys.includes(key)) fail();
      this.#pageParentKeys.push(key);
      this.#registerArrayExpectation(key, `page:${pageIndex}`);
    });

    const rawRoot = access.document.catalog.get(PDFName.of('StructTreeRoot'));
    const root = requiredDictionary(resolveObject(access.document.context, rawRoot));
    const rawRoleMap = root.get(PDFName.of('RoleMap'));
    this.#roleMap = rawRoleMap === undefined
      ? null
      : requiredDictionary(resolveObject(access.document.context, rawRoleMap));
    this.#readParentTree(root.get(PDFName.of('ParentTree')), 0);
    this.#walkStructure(root);
    this.#validateParentTreeMappings();
  }

  inspect(): InternalInspection {
    const pages = this.#document.getPages();
    const anchorsByPage = pages.map(() => [] as ReadingAnchor[]);

    const visitChildrenInOrder = (parent: StructureNode): void => {
      for (const { node: sibling, index } of parent.children) {
        if (SAFE_PARENT_ROLES.has(parent.role) && parent.reference !== null) {
          if (sibling.reference !== null && SAFE_ANCHOR_ROLES.has(sibling.role)) {
            for (const pageIndex of sibling.pageIndices) {
              const pageAnchors = anchorsByPage[pageIndex];
              if (pageAnchors === undefined) continue;
              const id = anchorId(pageIndex, parent.reference, sibling.reference);
              pageAnchors.push(Object.freeze({
                id,
                role: sibling.role,
                label: anchorLabel(this.#document, sibling),
              }));
              this.#resolvedAnchors.set(id, Object.freeze({
                pageIndex,
                parent: parent.dictionary,
                parentRef: parent.reference,
                sibling: sibling.dictionary,
                siblingRef: sibling.reference,
                siblingIndex: index,
              }));
            }
          }
        }
        visitChildrenInOrder(sibling);
      }
    };
    for (const root of this.#structureElements) {
      if (root.parent === null) visitChildrenInOrder(root);
    }

    const capabilities = anchorsByPage.map((anchors, pageIndex): ImageCapability => {
      const pageKey = this.#pageParentKeys[pageIndex];
      return pageKey !== null && pageKey !== undefined
        ? Object.freeze({ kind: 'tagged', anchors: Object.freeze(anchors) })
        : Object.freeze({ kind: 'blocked', reason: BLOCKED_REASON });
    });
    return Object.freeze({
      capabilities: Object.freeze(capabilities),
      anchors: this.#resolvedAnchors,
    });
  }

  #consumeVisit(): void {
    this.#visits += 1;
    if (this.#visits > this.#maximumVisits) fail();
  }

  #registerArrayExpectation(
    key: number,
    owner: string,
  ): Extract<ParentTreeExpectation, { kind: 'array' }> {
    const existing = this.#expectations.get(key);
    if (existing !== undefined) {
      if (existing.owner !== owner || existing.kind !== 'array') fail();
      return existing;
    }
    const expectation = { kind: 'array' as const, owner, entries: new Map<number, PDFDict>() };
    this.#expectations.set(key, expectation);
    return expectation;
  }

  #registerSingleExpectation(key: number, owner: string, entry: PDFDict): void {
    if (this.#expectations.has(key)) fail();
    this.#expectations.set(key, { kind: 'single', owner, entry });
  }

  #readParentTree(raw: unknown, depth: number): ParentTreeRange {
    this.#consumeVisit();
    if (depth > this.#limits.maxNestingDepth) fail();
    const dictionary = requiredDictionary(resolveObject(this.#document.context, raw));
    if (this.#parentTreeNodes.has(dictionary)) fail();
    this.#parentTreeNodes.add(dictionary);

    const rawKids = dictionary.get(PDFName.of('Kids'));
    const rawNumbers = dictionary.get(PDFName.of('Nums'));
    if ((rawKids === undefined) === (rawNumbers === undefined)) fail();

    let range: ParentTreeRange;
    if (rawNumbers !== undefined) {
      const values = arrayValues(
        resolveObject(this.#document.context, rawNumbers),
        this.#maximumVisits,
      );
      if (values.length === 0 || values.length % 2 !== 0) fail();
      let minimum = Number.POSITIVE_INFINITY;
      let maximum = Number.NEGATIVE_INFINITY;
      let previous = -1;
      for (let index = 0; index < values.length; index += 2) {
        this.#consumeVisit();
        const key = integer(resolveObject(this.#document.context, values[index]));
        if (key <= previous || this.#parentTree.has(key)) fail();
        const value = resolveObject(this.#document.context, values[index + 1]);
        if (!(value instanceof PDFArray) && !(value instanceof PDFDict)) fail();
        this.#parentTree.set(key, value);
        previous = key;
        minimum = Math.min(minimum, key);
        maximum = Math.max(maximum, key);
      }
      range = Object.freeze({ minimum, maximum });
    } else {
      const kids = arrayValues(
        resolveObject(this.#document.context, rawKids),
        this.#maximumVisits,
      );
      if (kids.length === 0) fail();
      const ranges = kids.map((child) => this.#readParentTree(child, depth + 1));
      for (let index = 1; index < ranges.length; index += 1) {
        if (ranges[index - 1]!.maximum >= ranges[index]!.minimum) fail();
      }
      range = Object.freeze({
        minimum: ranges[0]!.minimum,
        maximum: ranges[ranges.length - 1]!.maximum,
      });
    }

    const rawLimits = dictionary.get(PDFName.of('Limits'));
    if (rawLimits !== undefined) {
      const limits = arrayValues(
        resolveObject(this.#document.context, rawLimits),
        2,
      );
      if (
        limits.length !== 2
        || integer(resolveObject(this.#document.context, limits[0])) !== range.minimum
        || integer(resolveObject(this.#document.context, limits[1])) !== range.maximum
      ) fail();
    }
    return range;
  }

  #walkStructure(root: PDFDict): void {
    const rawKids = root.get(PDFName.of('K'));
    if (rawKids === undefined) fail();
    const inheritedPage = pageReference(
      root.get(PDFName.of('Pg')),
      null,
      this.#pageIndices,
    );
    const kids = resolveObject(this.#document.context, rawKids);
    if (kids instanceof PDFArray) {
      const values = arrayValues(kids, this.#maximumVisits);
      values.forEach((child, index) => {
        this.#walkKid(child, null, root, inheritedPage, [], 0, index);
      });
      return;
    }
    this.#walkKid(rawKids, null, root, inheritedPage, [], 0, 0);
  }

  #walkKid(
    raw: unknown,
    parent: StructureNode | null,
    expectedParent: PDFDict,
    inheritedPage: PDFRef | null,
    path: readonly StructureNode[],
    depth: number,
    index: number,
  ): void {
    this.#consumeVisit();
    if (depth > this.#limits.maxNestingDepth) fail();
    const value = resolveObject(this.#document.context, raw);
    if (value instanceof PDFNumber) {
      if (parent === null) fail();
      const mcid = integer(value);
      const pageRef = inheritedPage;
      if (pageRef === null) fail();
      const pageIndex = this.#pageIndices.get(referenceKey(pageRef));
      const parentKey = pageIndex === undefined ? undefined : this.#pageParentKeys[pageIndex];
      if (pageIndex === undefined || parentKey === undefined || parentKey === null) fail();
      this.#recordContentMapping(parentKey, `page:${pageIndex}`, mcid, parent);
      this.#markContentPages(path, pageIndex);
      return;
    }
    if (value instanceof PDFArray) fail();
    const dictionary = requiredDictionary(value);
    const rawType = dictionary.get(PDFName.of('Type'));
    const type = rawType === undefined
      ? null
      : name(resolveObject(this.#document.context, rawType));
    if (type === 'StructElem' || (type === null && dictionary.get(PDFName.of('S')) !== undefined)) {
      const node = this.#visitStructureElement(
        raw,
        dictionary,
        parent,
        expectedParent,
        inheritedPage,
        path,
        depth,
      );
      if (parent !== null) parent.children.push(Object.freeze({ node, index }));
      return;
    }
    if (parent === null) fail();
    if (type === 'MCR') {
      this.#visitMarkedContent(dictionary, parent, inheritedPage, path);
      return;
    }
    if (type === 'OBJR') {
      this.#visitObjectReference(dictionary, parent, inheritedPage, path);
      return;
    }
    fail();
  }

  #visitStructureElement(
    raw: unknown,
    dictionary: PDFDict,
    parent: StructureNode | null,
    expectedParent: PDFDict,
    inheritedPage: PDFRef | null,
    path: readonly StructureNode[],
    depth: number,
  ): StructureNode {
    if (this.#structureNodes.has(dictionary)) fail();
    this.#structureNodes.add(dictionary);
    const rawParent = dictionary.get(PDFName.of('P'));
    if (rawParent === undefined || resolveObject(this.#document.context, rawParent) !== expectedParent) fail();
    const role = this.#resolveRole(name(getResolved(this.#document, dictionary, 'S')));
    const rawPage = dictionary.get(PDFName.of('Pg'));
    const currentPage = pageReference(rawPage, inheritedPage, this.#pageIndices);
    const reference = raw instanceof PDFRef ? raw : null;
    const node: StructureNode = {
      dictionary,
      reference,
      role,
      parent,
      children: [],
      pageIndices: new Set(),
      ordinal: 0,
    };
    if (parent !== null) {
      node.ordinal = parent.children.filter(({ node: sibling }) => sibling.role === role).length + 1;
    } else {
      node.ordinal = this.#structureElements.filter((sibling) => sibling.parent === null && sibling.role === role).length + 1;
    }
    this.#structureElements.push(node);

    const rawKids = dictionary.get(PDFName.of('K'));
    if (rawKids === undefined) fail();
    const nextPath = [...path, node];
    const kids = resolveObject(this.#document.context, rawKids);
    if (kids instanceof PDFArray) {
      const values = arrayValues(kids, this.#maximumVisits);
      values.forEach((child, childIndex) => {
        this.#walkKid(child, node, dictionary, currentPage, nextPath, depth + 1, childIndex);
      });
    } else {
      this.#walkKid(rawKids, node, dictionary, currentPage, nextPath, depth + 1, 0);
    }
    return node;
  }

  #visitMarkedContent(
    dictionary: PDFDict,
    owner: StructureNode,
    inheritedPage: PDFRef | null,
    path: readonly StructureNode[],
  ): void {
    const pageRef = pageReference(
      dictionary.get(PDFName.of('Pg')),
      inheritedPage,
      this.#pageIndices,
    );
    if (pageRef === null) fail();
    const pageIndex = this.#pageIndices.get(referenceKey(pageRef));
    if (pageIndex === undefined) fail();
    const mcid = integer(getResolved(this.#document, dictionary, 'MCID'));
    const rawStream = dictionary.get(PDFName.of('Stm'));
    if (rawStream === undefined) {
      const key = this.#pageParentKeys[pageIndex];
      if (key === null || key === undefined) fail();
      this.#recordContentMapping(key, `page:${pageIndex}`, mcid, owner);
    } else {
      if (!(rawStream instanceof PDFRef)) fail();
      const stream = resolveObject(this.#document.context, rawStream);
      if (!(stream instanceof PDFRawStream)) fail();
      const key = integer(getResolved(this.#document, stream.dict, 'StructParents'));
      this.#recordContentMapping(key, `stream:${referenceKey(rawStream)}`, mcid, owner);
    }
    this.#markContentPages(path, pageIndex);
  }

  #visitObjectReference(
    dictionary: PDFDict,
    owner: StructureNode,
    inheritedPage: PDFRef | null,
    path: readonly StructureNode[],
  ): void {
    const rawObject = dictionary.get(PDFName.of('Obj'));
    if (!(rawObject instanceof PDFRef)) fail();
    const target = requiredDictionary(resolveObject(this.#document.context, rawObject));
    const rawType = target.get(PDFName.of('Type'));
    if (rawType !== undefined && name(resolveObject(this.#document.context, rawType)) !== 'Annot') fail();
    if (target.get(PDFName.of('Subtype')) === undefined) fail();
    const key = integer(getResolved(this.#document, target, 'StructParent'));
    this.#registerSingleExpectation(key, `annotation:${referenceKey(rawObject)}`, owner.dictionary);
    const pageRef = pageReference(
      dictionary.get(PDFName.of('Pg')),
      inheritedPage,
      this.#pageIndices,
    );
    const effectivePage = pageRef ?? pageReference(target.get(PDFName.of('P')), null, this.#pageIndices);
    if (effectivePage !== null) {
      const pageIndex = this.#pageIndices.get(referenceKey(effectivePage));
      if (pageIndex === undefined) fail();
      this.#markContentPages(path, pageIndex);
    }
  }

  #recordContentMapping(
    key: number,
    owner: string,
    mcid: number,
    structureElement: PDFDict | StructureNode,
  ): void {
    const expectation = this.#registerArrayExpectation(key, owner);
    const dictionary = structureElement instanceof PDFDict
      ? structureElement
      : structureElement.dictionary;
    if (expectation.entries.has(mcid)) fail();
    expectation.entries.set(mcid, dictionary);
  }

  #markContentPages(path: readonly StructureNode[], pageIndex: number): void {
    for (const node of path) node.pageIndices.add(pageIndex);
  }

  #resolveRole(initial: string): string {
    const visited = new Set<string>();
    let role = initial;
    for (let depth = 0; depth <= this.#limits.maxNestingDepth; depth += 1) {
      if (visited.has(role)) fail();
      visited.add(role);
      const mapped = this.#roleMap?.get(PDFName.of(role));
      if (mapped === undefined) return STANDARD_ROLES.has(role) ? role : fail();
      const resolved = resolveObject(this.#document.context, mapped);
      role = name(resolved);
    }
    return fail();
  }

  #validateParentTreeMappings(): void {
    for (const [key, expectation] of this.#expectations) {
      this.#consumeVisit();
      const rawValue = this.#parentTree.get(key);
      if (rawValue === undefined) fail();
      const value = resolveObject(this.#document.context, rawValue);
      if (expectation.kind === 'single') {
        if (!(value instanceof PDFDict) || value !== expectation.entry) fail();
        continue;
      }
      if (!(value instanceof PDFArray)) fail();
      const entries = arrayValues(value, this.#maximumVisits);
      for (let index = 0; index < entries.length; index += 1) {
        this.#consumeVisit();
        const rawEntry = entries[index];
        if (rawEntry === PDFNull) continue;
        const expected = expectation.entries.get(index);
        const resolved = requiredDictionary(resolveObject(this.#document.context, rawEntry));
        if (expected === undefined || resolved !== expected) fail();
      }
      for (const [mcid, expected] of expectation.entries) {
        const rawEntry = entries[mcid];
        if (rawEntry === undefined || rawEntry === PDFNull) fail();
        if (requiredDictionary(resolveObject(this.#document.context, rawEntry)) !== expected) fail();
      }
    }
  }
}

function inspectTaggedStructure(store: ObjectStore): InternalInspection {
  return new TaggedStructureInspector(store).inspect();
}

export function inspectImageCapabilities(
  store: ObjectStore,
  policy: DocumentPolicyEvidence | null,
): readonly ImageCapability[] {
  const blocked = (): readonly ImageCapability[] => Object.freeze(
    Array.from({ length: store.pageCount() }, () => Object.freeze({
      kind: 'blocked' as const,
      reason: BLOCKED_REASON,
    })),
  );
  if (policy === null) return blocked();
  if (permitsUnstructuredImageInsertion(policy)) {
    return Object.freeze(
      Array.from({ length: store.pageCount() }, () => Object.freeze({ kind: 'plain' as const })),
    );
  }
  try {
    return inspectTaggedStructure(store).capabilities;
  } catch {
    return blocked();
  }
}

export function resolveReadingAnchor(
  store: ObjectStore,
  pageIndex: number,
  id: string,
): ResolvedReadingAnchor | null {
  try {
    const inspection = inspectTaggedStructure(store);
    const anchor = inspection.anchors.get(id);
    return anchor?.pageIndex === pageIndex ? anchor : null;
  } catch {
    return null;
  }
}
