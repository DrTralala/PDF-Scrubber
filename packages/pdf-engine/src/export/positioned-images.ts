import {
  PDFArray,
  PDFDict,
  PDFHexString,
  PDFImage,
  PDFName,
  PDFNull,
  PDFNumber,
  PDFObject,
  PDFOperator,
  PDFOperatorNames,
  PDFDocument,
  PDFRawStream,
  PDFRef,
  PDFStream,
  PDFString,
  beginMarkedContent,
  concatTransformationMatrix,
  drawObject,
  endMarkedContent,
  popGraphicsState,
  pushGraphicsState,
} from 'pdf-lib';

import {
  tokeniseContentStream,
  type ContentOperation,
  type PdfOperand,
} from '../content/tokeniser';
import type { EngineLimits } from '../limits';
import {
  AmbiguousTransformError,
  multiply,
  type Matrix,
} from '../geometry/matrix';
import { canonicalToPdf, type PageSpace } from '../geometry/page-space';
import type { CanonicalBounds } from '../model';
import {
  detectDocumentPolicy,
  permitsUnstructuredImageInsertion,
  type DocumentPolicyEvidence,
} from '../pdf/policy';
import {
  OBJECT_STORE_ANALYSIS_ACCESS,
  ObjectStore,
} from '../pdf/object-store';
import {
  inspectImageCapabilities,
  resolveReadingAnchor,
  type ImageAccessibility,
  type ResolvedReadingAnchor,
} from '../pdf/image-structure';
import { PdfEngineError } from '../pdf/stream-codecs';
import type {
  MutationExpectation,
  RuntimeValidationEvidence,
} from '../validation/pdfjs-validator';

export type PositionedImage = Readonly<{
  pageIndex: number;
  bounds: CanonicalBounds;
  format: 'png' | 'jpeg';
  bytes: Uint8Array;
  accessibility?: ImageAccessibility;
}>;

export type PositionedImageDimensions = Readonly<{
  width: number;
  height: number;
  pixels: number;
  orientation: number;
}>;

type PreparedImageBase = Readonly<{
  placement: PositionedImage;
  key: string;
}>;

type PreparedImage = Readonly<{
  placement: PositionedImage;
  key: string;
  accessibility: PreparedAccessibility;
}>;

type PreparedAccessibility = {
  kind: 'plain' | 'decorative';
} | {
  kind: 'meaningful';
  alt: string;
  anchorId: string;
  side: 'before' | 'after';
  anchor: ResolvedReadingAnchor;
  mcid: number;
  figureRef?: PDFRef;
};

type FigureExpectation = Readonly<{
  placement: PreparedImage;
  reference: PDFRef;
}>;

type ParentKidsExpectation = Readonly<{
  reference: PDFRef;
  children: readonly PDFObject[];
}>;

type ParentTreeExpectation = Readonly<{
  pageIndex: number;
  key: number;
  originalEntries: readonly PDFObject[];
  figures: readonly FigureExpectation[];
}>;

type StructureExpectations = Readonly<{
  figures: readonly FigureExpectation[];
  parents: readonly ParentKidsExpectation[];
  parentTree: readonly ParentTreeExpectation[];
}>;

type EmbeddedImage = Readonly<{
  format: PositionedImage['format'];
  bytes: Uint8Array;
  image: PDFImage;
}>;

type PdfImageKey = Readonly<{
  format: PositionedImage['format'];
  bytes: Uint8Array;
}>;

type PositionedImageValidator = (
  sourceBytes: Uint8Array,
  candidateBytes: Uint8Array,
  expectation: MutationExpectation,
) => Promise<RuntimeValidationEvidence>;

function malformed(message: string): never {
  throw new PdfEngineError('MALFORMED_INPUT', message);
}

function resourceLimit(
  message: string,
  resource: 'fileBytes' | 'imagePixels' | 'operations' | 'indirectObjects',
  limit: number,
  observed: number,
): never {
  throw new PdfEngineError('RESOURCE_LIMIT', message, {
    resource,
    limit,
    ...(resource === 'fileBytes' ? { observedBytes: observed } :
      resource === 'imagePixels' ? { observedPixels: observed } :
        resource === 'operations' ? { observedOperations: observed } :
          { observedObjects: observed }),
  });
}

function uint32(bytes: Uint8Array, offset: number): number {
  return bytes[offset]! * 0x1000000
    + bytes[offset + 1]! * 0x10000
    + bytes[offset + 2]! * 0x100
    + bytes[offset + 3]!;
}

function pngDimensions(bytes: Uint8Array): PositionedImageDimensions {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (
    bytes.byteLength < 24 ||
    signature.some((value, index) => bytes[index] !== value) ||
    uint32(bytes, 8) !== 13 ||
    bytes[12] !== 0x49 || bytes[13] !== 0x48 || bytes[14] !== 0x44 || bytes[15] !== 0x52
  ) return malformed('Positioned image is not a supported PNG');
  const width = uint32(bytes, 16);
  const height = uint32(bytes, 20);
  const pixels = width * height;
  if (width === 0 || height === 0 || !Number.isSafeInteger(pixels)) {
    return malformed('PNG dimensions are invalid');
  }
  return Object.freeze({ width, height, pixels, orientation: 1 });
}

function isJpegStartOfFrame(marker: number): boolean {
  return marker >= 0xc0 && marker <= 0xc3
    || marker >= 0xc5 && marker <= 0xc7
    || marker >= 0xc9 && marker <= 0xcb
    || marker >= 0xcd && marker <= 0xcf;
}

function jpegExifOrientation(
  bytes: Uint8Array,
  segmentOffset: number,
  segmentLength: number,
): number | null {
  const payload = segmentOffset + 2;
  const segmentEnd = segmentOffset + segmentLength;
  if (
    payload + 14 > segmentEnd
    || bytes[payload] !== 0x45
    || bytes[payload + 1] !== 0x78
    || bytes[payload + 2] !== 0x69
    || bytes[payload + 3] !== 0x66
    || bytes[payload + 4] !== 0
    || bytes[payload + 5] !== 0
  ) return null;

  const tiff = payload + 6;
  const littleEndian = bytes[tiff] === 0x49 && bytes[tiff + 1] === 0x49;
  const bigEndian = bytes[tiff] === 0x4d && bytes[tiff + 1] === 0x4d;
  if (!littleEndian && !bigEndian) return null;
  const read16 = (offset: number): number | null => {
    if (offset < tiff || offset + 2 > segmentEnd) return null;
    return littleEndian
      ? bytes[offset]! | bytes[offset + 1]! << 8
      : bytes[offset]! << 8 | bytes[offset + 1]!;
  };
  const read32 = (offset: number): number | null => {
    if (offset < tiff || offset + 4 > segmentEnd) return null;
    return littleEndian
      ? (bytes[offset]! | bytes[offset + 1]! << 8 | bytes[offset + 2]! << 16 | bytes[offset + 3]! << 24) >>> 0
      : bytes[offset]! * 0x1000000
        + bytes[offset + 1]! * 0x10000
        + bytes[offset + 2]! * 0x100
        + bytes[offset + 3]!;
  };
  const directoryOffset = read32(tiff + 4);
  if (directoryOffset === null) return null;
  const directory = tiff + directoryOffset;
  const entryCount = read16(directory);
  if (entryCount === null) return null;
  for (let index = 0; index < entryCount; index += 1) {
    const entry = directory + 2 + index * 12;
    if (entry + 12 > segmentEnd) return null;
    const tag = read16(entry);
    if (tag !== 0x0112) continue;
    const type = read16(entry + 2);
    const count = read32(entry + 4);
    if (type !== 3 || count !== 1) return null;
    const orientation = read16(entry + 8);
    return orientation !== null && orientation >= 1 && orientation <= 8
      ? orientation
      : null;
  }
  return null;
}

function jpegDimensions(bytes: Uint8Array): PositionedImageDimensions {
  if (bytes.byteLength < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return malformed('Positioned image is not a supported JPEG');
  }
  let offset = 2;
  let orientation = 1;
  while (offset < bytes.byteLength) {
    if (bytes[offset] !== 0xff) return malformed('JPEG marker sequence is malformed');
    while (bytes[offset] === 0xff) offset += 1;
    const marker = bytes[offset++];
    if (marker === undefined || marker === 0x00 || marker === 0xd8 || marker === 0xd9) {
      return malformed('JPEG marker sequence is malformed');
    }
    if (marker === 0x01 || marker >= 0xd0 && marker <= 0xd7) continue;
    if (offset + 2 > bytes.byteLength) return malformed('JPEG segment is truncated');
    const length = bytes[offset]! * 256 + bytes[offset + 1]!;
    if (length < 2 || offset + length > bytes.byteLength) {
      return malformed('JPEG segment is truncated');
    }
    if (marker === 0xe1) {
      orientation = jpegExifOrientation(bytes, offset, length) ?? orientation;
    }
    if (isJpegStartOfFrame(marker)) {
      if (length < 7) return malformed('JPEG frame header is truncated');
      const height = bytes[offset + 3]! * 256 + bytes[offset + 4]!;
      const width = bytes[offset + 5]! * 256 + bytes[offset + 6]!;
      const pixels = width * height;
      if (width === 0 || height === 0 || !Number.isSafeInteger(pixels)) {
        return malformed('JPEG dimensions are invalid');
      }
      return Object.freeze({ width, height, pixels, orientation });
    }
    offset += length;
  }
  return malformed('JPEG does not contain a supported frame');
}

/** Reads PNG/JPEG dimensions without decoding raster pixels. */
export function parsePositionedImageDimensions(
  bytes: Uint8Array,
  format: PositionedImage['format'],
): PositionedImageDimensions {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
    return malformed('Positioned image bytes must be a non-empty byte array');
  }
  return format === 'png' ? pngDimensions(bytes) : jpegDimensions(bytes);
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  return left.every((value, index) => value === right[index]);
}

function imageKey(format: PositionedImage['format'], bytes: Uint8Array): string {
  let first = 0x811c9dc5;
  let second = 0x9e3779b9;
  for (const byte of bytes) {
    first = Math.imul(first ^ byte, 0x01000193);
    second = Math.imul(second ^ byte, 0x85ebca6b);
  }
  return `${format}:${bytes.byteLength}:${first >>> 0}:${second >>> 0}`;
}

function validateBounds(bounds: unknown): asserts bounds is CanonicalBounds {
  if (bounds === null || typeof bounds !== 'object') {
    malformed('Positioned image bounds must be an object');
  }
  const candidate = bounds as Partial<CanonicalBounds>;
  if (
    ![candidate.x, candidate.y, candidate.width, candidate.height].every(Number.isFinite) ||
    candidate.width! <= 0 || candidate.height! <= 0
  ) malformed('Positioned image bounds must be finite and have positive dimensions');
  if (
    !Number.isFinite(candidate.x! + candidate.width!) ||
    !Number.isFinite(candidate.y! + candidate.height!)
  ) malformed('Positioned image edges must be finite');
}

function pageSpace(page: ReturnType<PDFDocument['getPage']>): PageSpace {
  const media = page.getMediaBox();
  const crop = page.getCropBox();
  const userUnit = page.node.lookupMaybe(PDFName.of('UserUnit'), PDFNumber)?.asNumber() ?? 1;
  return Object.freeze({
    mediaBox: Object.freeze([
      media.x,
      media.y,
      media.x + media.width,
      media.y + media.height,
    ]) as PageSpace['mediaBox'],
    cropBox: Object.freeze([
      crop.x,
      crop.y,
      crop.x + crop.width,
      crop.y + crop.height,
    ]) as PageSpace['mediaBox'],
    rotate: page.getRotation().angle,
    userUnit,
  });
}

function assertSameMetadata(
  source: PDFDocument,
  output: PDFDocument,
): void {
  const sourceInfoRef = source.context.trailerInfo.Info;
  const outputInfoRef = output.context.trailerInfo.Info;
  if ((sourceInfoRef === undefined) !== (outputInfoRef === undefined)) {
    throw new PdfEngineError('VALIDATION_FAILURE', 'Image export changed Info dictionary presence');
  }
  if (sourceInfoRef !== undefined && outputInfoRef !== undefined) {
    const sourceInfo = source.context.lookup(sourceInfoRef);
    const outputInfo = output.context.lookup(outputInfoRef);
    if (!(sourceInfo instanceof PDFDict) || !(outputInfo instanceof PDFDict)) {
      throw new PdfEngineError('VALIDATION_FAILURE', 'Image export produced an invalid Info dictionary');
    }
    const left = sourceInfo.entries();
    const right = outputInfo.entries();
    if (
      left.length !== right.length ||
      left.some(([name, value]) => outputInfo.get(name)?.toString() !== value.toString())
    ) {
      throw new PdfEngineError('VALIDATION_FAILURE', 'Image export changed Info dictionary values');
    }
  }

  const sourceMetadata = source.catalog.get(PDFName.of('Metadata'));
  const outputMetadata = output.catalog.get(PDFName.of('Metadata'));
  if ((sourceMetadata === undefined) !== (outputMetadata === undefined)) {
    throw new PdfEngineError('VALIDATION_FAILURE', 'Image export changed catalog Metadata presence');
  }
  if (sourceMetadata !== undefined && outputMetadata !== undefined) {
    const sourceStream = source.context.lookup(sourceMetadata);
    const outputStream = output.context.lookup(outputMetadata);
    if (
      !(sourceStream instanceof PDFRawStream) ||
      !(outputStream instanceof PDFRawStream) ||
      !sameBytes(sourceStream.contents, outputStream.contents)
    ) {
      throw new PdfEngineError('VALIDATION_FAILURE', 'Image export changed raw XMP metadata bytes');
    }
  }
}

function assertSamePolicy(
  source: DocumentPolicyEvidence,
  output: DocumentPolicyEvidence,
): void {
  if (JSON.stringify(source) !== JSON.stringify(output)) {
    throw new PdfEngineError('VALIDATION_FAILURE', 'Image export changed detected document policy evidence');
  }
}

function outputValidationFailure(message: string): never {
  throw new PdfEngineError('VALIDATION_FAILURE', message);
}

function pdfObjectMismatch(
  leftDocument: PDFDocument,
  leftValue: unknown,
  rightDocument: PDFDocument,
  rightValue: unknown,
  visitedReferences: ReadonlySet<string> = new Set(),
  path = 'root',
): string | null {
  let visited = visitedReferences;
  if (leftValue instanceof PDFRef && rightValue instanceof PDFRef) {
    const pair = `${leftValue.objectNumber}:${leftValue.generationNumber}|${rightValue.objectNumber}:${rightValue.generationNumber}`;
    if (visited.has(pair)) return null;
    visited = new Set([...visited, pair]);
  }
  const left = leftValue instanceof PDFRef
    ? leftDocument.context.lookup(leftValue)
    : leftValue;
  const right = rightValue instanceof PDFRef
    ? rightDocument.context.lookup(rightValue)
    : rightValue;
  if (left instanceof PDFRawStream || right instanceof PDFRawStream) {
    if (!(left instanceof PDFRawStream) || !(right instanceof PDFRawStream)) return path;
    if (!sameBytes(left.contents, right.contents)) return `${path} stream bytes`;
    return pdfObjectMismatch(leftDocument, left.dict, rightDocument, right.dict, visited, `${path} dictionary`);
  }
  if (left instanceof PDFDict || right instanceof PDFDict) {
    if (!(left instanceof PDFDict) || !(right instanceof PDFDict)) return path;
    const leftEntries = left.entries().filter(([key]) => key.asString() !== '/Length').sort(([first], [second]) =>
      first.asString().localeCompare(second.asString()));
    const rightEntries = right.entries().filter(([key]) => key.asString() !== '/Length').sort(([first], [second]) =>
      first.asString().localeCompare(second.asString()));
    if (leftEntries.length !== rightEntries.length) {
      const leftKeys = leftEntries.map(([key]) => key.asString()).join(',');
      const rightKeys = rightEntries.map(([key]) => key.asString()).join(',');
      return `${path} dictionary entries (${leftKeys} vs ${rightKeys})`;
    }
    for (let index = 0; index < leftEntries.length; index += 1) {
      const [key, value] = leftEntries[index]!;
      const rightEntry = rightEntries[index];
      if (rightEntry === undefined || key.asString() !== rightEntry[0].asString()) {
        return `${path} dictionary keys`;
      }
      const mismatch = pdfObjectMismatch(
        leftDocument,
        value,
        rightDocument,
        rightEntry[1],
        visited,
        `${path}/${key.asString()}`,
      );
      if (mismatch !== null) return mismatch;
    }
    return null;
  }
  if (left instanceof PDFArray || right instanceof PDFArray) {
    if (!(left instanceof PDFArray) || !(right instanceof PDFArray)) return path;
    if (left.size() !== right.size()) return `${path} array length`;
    for (let index = 0; index < left.size(); index += 1) {
      const mismatch = pdfObjectMismatch(
          leftDocument,
          left.get(index),
          rightDocument,
          right.get(index),
          visited,
          `${path}[${index}]`,
        );
      if (mismatch !== null) return mismatch;
    }
    return null;
  }
  return String(left) === String(right) ? null : path;
}

function closeEnough(actual: number, expected: number): boolean {
  return Math.abs(actual - expected) <= 1e-8 * Math.max(1, Math.abs(expected));
}

function unsupportedTaggedImage(reason: string): never {
  throw new PdfEngineError(
    'UNSUPPORTED_DOCUMENT',
    'Cannot add untagged images to tagged or PDF/UA PDFs without updating their accessibility structure',
    { reason },
  );
}

function resolvePdfObject(document: PDFDocument, value: unknown): unknown {
  if (!(value instanceof PDFRef)) return value;
  try {
    return document.context.lookup(value);
  } catch {
    return unsupportedTaggedImage('unresolvedStructureReference');
  }
}

function referenceKey(reference: PDFRef): string {
  return `${reference.objectNumber}:${reference.generationNumber}`;
}

function readParentTreeEntries(
  document: PDFDocument,
  limits: EngineLimits,
): ReadonlyMap<number, PDFObject> {
  const rawRoot = document.catalog.get(PDFName.of('StructTreeRoot'));
  const root = resolvePdfObject(document, rawRoot);
  if (!(root instanceof PDFDict)) return unsupportedTaggedImage('uninspectableStructureTree');
  const parentTree = resolvePdfObject(document, root.get(PDFName.of('ParentTree')));
  if (!(parentTree instanceof PDFDict)) return unsupportedTaggedImage('uninspectableParentTree');

  const entries = new Map<number, PDFObject>();
  const visited = new Set<PDFDict>();
  let visits = 0;
  const maximumVisits = Math.max(1, Math.min(limits.maxOperationsPerStream, limits.maxObjects * 8));
  const visit = (node: PDFDict, depth: number): void => {
    visits += 1;
    if (
      visits > maximumVisits
      || depth > limits.maxNestingDepth
      || visited.has(node)
    ) return unsupportedTaggedImage('uninspectableParentTree');
    visited.add(node);
    const rawNumbers = node.get(PDFName.of('Nums'));
    const rawKids = node.get(PDFName.of('Kids'));
    if ((rawNumbers === undefined) === (rawKids === undefined)) {
      return unsupportedTaggedImage('uninspectableParentTree');
    }
    if (rawNumbers !== undefined) {
      const numbers = resolvePdfObject(document, rawNumbers);
      if (!(numbers instanceof PDFArray) || numbers.size() === 0 || numbers.size() % 2 !== 0) {
        return unsupportedTaggedImage('uninspectableParentTree');
      }
      let previous = -1;
      for (let index = 0; index < numbers.size(); index += 2) {
        visits += 1;
        const keyValue = resolvePdfObject(document, numbers.get(index));
        if (!(keyValue instanceof PDFNumber)) {
          return unsupportedTaggedImage('uninspectableParentTree');
        }
        const key = keyValue.asNumber();
        const value = numbers.get(index + 1);
        if (!Number.isSafeInteger(key) || key < 0 || key <= previous || entries.has(key)) {
          return unsupportedTaggedImage('uninspectableParentTree');
        }
        entries.set(key, value);
        previous = key;
        if (visits > maximumVisits) return unsupportedTaggedImage('uninspectableParentTree');
      }
      return;
    }
    const kids = resolvePdfObject(document, rawKids);
    if (!(kids instanceof PDFArray) || kids.size() === 0) {
      return unsupportedTaggedImage('uninspectableParentTree');
    }
    for (const rawChild of kids.asArray()) {
      const child = resolvePdfObject(document, rawChild);
      if (!(child instanceof PDFDict)) return unsupportedTaggedImage('uninspectableParentTree');
      visit(child, depth + 1);
    }
  };
  visit(parentTree, 0);
  return entries;
}

function taggedPageParentKey(document: PDFDocument, pageIndex: number): number {
  const rawKey = document.getPage(pageIndex).node.get(PDFName.of('StructParents'));
  const value = resolvePdfObject(document, rawKey);
  if (!(value instanceof PDFNumber)) return unsupportedTaggedImage('missingPageParentTreeKey');
  const key = value.asNumber();
  if (!Number.isSafeInteger(key) || key < 0) {
    return unsupportedTaggedImage('invalidPageParentTreeKey');
  }
  return key;
}

function inlineMarkedContentId(properties: PdfOperand): number | null {
  if (properties.kind !== 'dictionary') return null;
  const matches = properties.entries.filter(([key]) => key.value === 'MCID');
  if (matches.length === 0) return null;
  if (matches.length !== 1 || matches[0]?.[1].kind !== 'number') {
    return unsupportedTaggedImage('uninspectablePageMarkedContent');
  }
  const mcid = matches[0][1].value;
  if (!Number.isSafeInteger(mcid) || mcid < 0) {
    return unsupportedTaggedImage('invalidPageMarkedContentId');
  }
  return mcid;
}

function markedContentId(
  document: PDFDocument,
  pageIndex: number,
  operation: ContentOperation,
): number | null {
  if (
    operation.operands.length !== 2
    || operation.operands[0]?.kind !== 'name'
  ) return unsupportedTaggedImage('uninspectablePageMarkedContent');
  const properties = operation.operands[1];
  if (properties === undefined) return unsupportedTaggedImage('uninspectablePageMarkedContent');
  if (properties.kind === 'dictionary') return inlineMarkedContentId(properties);
  if (properties.kind !== 'name') return unsupportedTaggedImage('uninspectablePageMarkedContent');

  const page = document.getPage(pageIndex);
  const propertyResources = page.node.Resources()?.lookupMaybe(PDFName.of('Properties'), PDFDict);
  const rawDictionary = propertyResources?.get(PDFName.of(properties.value));
  const dictionary = resolvePdfObject(document, rawDictionary);
  if (!(dictionary instanceof PDFDict)) {
    return unsupportedTaggedImage('uninspectablePageMarkedContent');
  }
  const rawMcid = dictionary.get(PDFName.of('MCID'));
  if (rawMcid === undefined) return null;
  const value = resolvePdfObject(document, rawMcid);
  if (!(value instanceof PDFNumber)) return unsupportedTaggedImage('invalidPageMarkedContentId');
  const mcid = value.asNumber();
  if (!Number.isSafeInteger(mcid) || mcid < 0) {
    return unsupportedTaggedImage('invalidPageMarkedContentId');
  }
  return mcid;
}

function maximumPageMarkedContentId(
  store: ObjectStore,
  pageIndex: number,
  limits: EngineLimits,
): number {
  const { document } = store[OBJECT_STORE_ANALYSIS_ACCESS]();
  let maximum = -1;
  for (const stream of store.listPageStreams(pageIndex)) {
    if (stream.path.length !== 1 || stream.path[0]?.kind !== 'pageContents') continue;
    let operations: readonly ContentOperation[];
    try {
      operations = tokeniseContentStream(stream.decodedBytes, limits);
    } catch {
      return unsupportedTaggedImage('uninspectablePageMarkedContent');
    }
    for (const operation of operations) {
      if (operation.operator !== 'BDC' && operation.operator !== 'DP') continue;
      const mcid = markedContentId(document, pageIndex, operation);
      if (mcid !== null) maximum = Math.max(maximum, mcid);
    }
  }
  return maximum;
}

function exactKeys(value: Readonly<Record<string, unknown>>, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

function prepareAccessibility(
  store: ObjectStore,
  sourcePolicy: DocumentPolicyEvidence,
  placements: readonly PreparedImageBase[],
): readonly PreparedImage[] {
  const tagged = !permitsUnstructuredImageInsertion(sourcePolicy);
  const capabilities = inspectImageCapabilities(store, sourcePolicy);
  const anchors = new Map<string, ResolvedReadingAnchor>();
  return Object.freeze(placements.map(({ placement, key }): PreparedImage => {
    const capability = capabilities[placement.pageIndex];
    if (capability === undefined || capability.kind === 'blocked') {
      return unsupportedTaggedImage('uninspectableStructureTree');
    }
    const rawAccessibility = (placement as PositionedImage & { accessibility?: unknown }).accessibility;
    if (rawAccessibility === undefined) {
      if (tagged) return unsupportedTaggedImage('missingImageAccessibility');
      return Object.freeze({ placement, key, accessibility: Object.freeze({ kind: 'plain' }) });
    }
    if (
      rawAccessibility === null
      || typeof rawAccessibility !== 'object'
      || Array.isArray(rawAccessibility)
    ) malformed('Image accessibility classification is invalid');
    const classification = rawAccessibility as Readonly<Record<string, unknown>>;
    if (classification.kind === 'decorative') {
      if (!exactKeys(classification, ['kind'])) malformed('Decorative image classification is invalid');
      return Object.freeze({ placement, key, accessibility: Object.freeze({ kind: 'decorative' }) });
    }
    if (classification.kind !== 'meaningful') {
      malformed('Image accessibility classification is invalid');
    }
    if (!exactKeys(classification, ['kind', 'alt', 'anchorId', 'side'])) {
      malformed('Meaningful image classification is invalid');
    }
    const { alt, anchorId, side } = classification;
    if (typeof alt !== 'string' || alt.trim().length === 0) {
      malformed('Meaningful images require a non-empty description');
    }
    if (typeof anchorId !== 'string' || anchorId.length === 0) {
      malformed('Meaningful images require a reading position');
    }
    if (side !== 'before' && side !== 'after') {
      malformed('Meaningful image reading position is invalid');
    }
    if (!tagged || capability.kind !== 'tagged') {
      return unsupportedTaggedImage('meaningfulImageRequiresTaggedStructure');
    }
    let anchor = anchors.get(anchorId);
    if (anchor === undefined) {
      anchor = resolveReadingAnchor(store, placement.pageIndex, anchorId) ?? undefined;
      if (anchor !== undefined) anchors.set(anchorId, anchor);
    }
    if (anchor === undefined || anchor.pageIndex !== placement.pageIndex) {
      malformed('Meaningful image reading position does not match its target page');
    }
    return Object.freeze({
      placement,
      key,
      accessibility: Object.freeze({
        kind: 'meaningful' as const,
        alt,
        anchorId,
        side: side as 'before' | 'after',
        anchor,
        mcid: -1,
      }),
    });
  }));
}

function assignPageMarkedContentIds(
  store: ObjectStore,
  placements: readonly PreparedImage[],
  limits: EngineLimits,
): readonly PreparedImage[] {
  const { document } = store[OBJECT_STORE_ANALYSIS_ACCESS]();
  const meaningfulByPage = new Map<number, PreparedImage[]>();
  for (const placement of placements) {
    if (placement.accessibility.kind !== 'meaningful') continue;
    const pagePlacements = meaningfulByPage.get(placement.placement.pageIndex) ?? [];
    pagePlacements.push(placement);
    meaningfulByPage.set(placement.placement.pageIndex, pagePlacements);
  }
  if (meaningfulByPage.size === 0) return placements;

  const parentTree = readParentTreeEntries(document, limits);
  const assigned = new Map<PreparedImage, PreparedImage>();
  for (const [pageIndex, pagePlacements] of meaningfulByPage) {
    const key = taggedPageParentKey(document, pageIndex);
    const rawMapping = parentTree.get(key);
    const mapping = resolvePdfObject(document, rawMapping);
    if (!(mapping instanceof PDFArray)) return unsupportedTaggedImage('missingPageParentTreeMapping');
    let nextMcid = Math.max(mapping.size(), maximumPageMarkedContentId(store, pageIndex, limits) + 1);
    for (const placement of pagePlacements) {
      if (nextMcid >= limits.maxOperationsPerStream) {
        resourceLimit(
          'Accessible image export exceeds the marked-content limit',
          'operations',
          limits.maxOperationsPerStream,
          nextMcid + 1,
        );
      }
      const accessibility = placement.accessibility;
      if (accessibility.kind !== 'meaningful') continue;
      assigned.set(placement, Object.freeze({
        ...placement,
        accessibility: Object.freeze({ ...accessibility, mcid: nextMcid }),
      }));
      nextMcid += 1;
    }
  }
  return Object.freeze(placements.map((placement) => assigned.get(placement) ?? placement));
}

function applyAccessibleStructure(
  store: ObjectStore,
  placements: readonly PreparedImage[],
  limits: EngineLimits,
): Readonly<{ placements: readonly PreparedImage[]; expectations: StructureExpectations }> {
  const { document } = store[OBJECT_STORE_ANALYSIS_ACCESS]();
  const meaningful = placements.filter(({ accessibility }) => accessibility.kind === 'meaningful');
  if (meaningful.length === 0) {
    return Object.freeze({
      placements,
      expectations: Object.freeze({ figures: Object.freeze([]), parents: Object.freeze([]), parentTree: Object.freeze([]) }),
    });
  }

  const withMcids = assignPageMarkedContentIds(store, placements, limits);
  const figures: FigureExpectation[] = [];
  const finalPlacements: PreparedImage[] = [];
  for (const placement of withMcids) {
    const accessibility = placement.accessibility;
    if (accessibility.kind !== 'meaningful') {
      finalPlacements.push(placement);
      continue;
    }
    const figure = PDFDict.withContext(document.context);
    figure.set(PDFName.of('Type'), PDFName.of('StructElem'));
    figure.set(PDFName.of('S'), PDFName.of('Figure'));
    figure.set(PDFName.of('P'), accessibility.anchor.parentRef);
    figure.set(PDFName.of('Pg'), document.getPage(placement.placement.pageIndex).ref);
    figure.set(PDFName.of('K'), PDFNumber.of(accessibility.mcid));
    figure.set(PDFName.of('Alt'), PDFHexString.fromText(accessibility.alt));
    const reference = document.context.register(figure);
    const withReference = Object.freeze({
      ...placement,
      accessibility: Object.freeze({ ...accessibility, figureRef: reference }),
    });
    finalPlacements.push(withReference);
    figures.push(Object.freeze({ placement: withReference, reference }));
  }

  const parentTree = readParentTreeEntries(document, limits);
  const pageGroups = new Map<number, FigureExpectation[]>();
  for (const figure of figures) {
    const pageIndex = figure.placement.placement.pageIndex;
    const pageFigures = pageGroups.get(pageIndex) ?? [];
    pageFigures.push(figure);
    pageGroups.set(pageIndex, pageFigures);
  }
  const parentTreeExpectations: ParentTreeExpectation[] = [];
  for (const [pageIndex, pageFigures] of pageGroups) {
    const key = taggedPageParentKey(document, pageIndex);
    const mapping = resolvePdfObject(document, parentTree.get(key));
    if (!(mapping instanceof PDFArray)) return unsupportedTaggedImage('missingPageParentTreeMapping');
    const originalEntries = Object.freeze([...mapping.asArray()]);
    for (const { placement, reference } of pageFigures) {
      const accessibility = placement.accessibility;
      if (accessibility.kind !== 'meaningful') continue;
      while (mapping.size() <= accessibility.mcid) mapping.push(PDFNull);
      mapping.set(accessibility.mcid, reference);
    }
    parentTreeExpectations.push(Object.freeze({
      pageIndex,
      key,
      originalEntries,
      figures: Object.freeze(pageFigures),
    }));
  }

  type SiblingInsertions = {
    anchor: ResolvedReadingAnchor;
    before: FigureExpectation[];
    after: FigureExpectation[];
  };
  const insertionsByParent = new Map<string, Map<string, SiblingInsertions>>();
  for (const figure of figures) {
    const accessibility = figure.placement.accessibility;
    if (accessibility.kind !== 'meaningful') continue;
    const parentKey = referenceKey(accessibility.anchor.parentRef);
    const siblings = insertionsByParent.get(parentKey) ?? new Map<string, SiblingInsertions>();
    const siblingKey = referenceKey(accessibility.anchor.siblingRef);
    const insertion = siblings.get(siblingKey) ?? {
      anchor: accessibility.anchor,
      before: [],
      after: [],
    };
    insertion[accessibility.side].push(figure);
    siblings.set(siblingKey, insertion);
    insertionsByParent.set(parentKey, siblings);
  }

  const parentExpectations: ParentKidsExpectation[] = [];
  for (const [parentKey, siblingInsertions] of insertionsByParent) {
    const firstInsertion = siblingInsertions.values().next().value as SiblingInsertions | undefined;
    if (firstInsertion === undefined) continue;
    const parentRef = firstInsertion.anchor.parentRef;
    const parent = document.context.lookup(parentRef);
    if (!(parent instanceof PDFDict) || referenceKey(parentRef) !== parentKey) {
      return unsupportedTaggedImage('unresolvedStructureParent');
    }
    const rawKids = parent.get(PDFName.of('K'));
    if (rawKids === undefined) return unsupportedTaggedImage('missingStructureChildren');
    const resolvedKids = resolvePdfObject(document, rawKids);
    const originalChildren = resolvedKids instanceof PDFArray
      ? [...resolvedKids.asArray()]
      : [rawKids];
    const children: PDFObject[] = [];
    const insertedSiblings = new Set<string>();
    for (let index = 0; index < originalChildren.length; index += 1) {
      const child = originalChildren[index]!;
      const siblingKey = child instanceof PDFRef ? referenceKey(child) : null;
      const insertion = siblingKey === null ? undefined : siblingInsertions.get(siblingKey);
      if (insertion === undefined) {
        children.push(child);
        continue;
      }
      if (index !== insertion.anchor.siblingIndex) {
        return unsupportedTaggedImage('changedStructurePosition');
      }
      insertedSiblings.add(siblingKey!);
      for (const figure of insertion.before) children.push(figure.reference);
      children.push(child);
      for (const figure of insertion.after) children.push(figure.reference);
    }
    if (insertedSiblings.size !== siblingInsertions.size) {
      return unsupportedTaggedImage('unresolvedStructureSibling');
    }
    const updatedKids = PDFArray.withContext(document.context);
    for (const child of children) updatedKids.push(child);
    parent.set(PDFName.of('K'), updatedKids);
    parentExpectations.push(Object.freeze({ reference: parentRef, children: Object.freeze(children) }));
  }

  return Object.freeze({
    placements: Object.freeze(finalPlacements),
    expectations: Object.freeze({
      figures: Object.freeze(figures),
      parents: Object.freeze(parentExpectations),
      parentTree: Object.freeze(parentTreeExpectations),
    }),
  });
}

function assertImageOperationCount(
  placements: readonly PreparedImage[],
  limits: EngineLimits,
): void {
  const operationCount = placements.reduce(
    (count, { accessibility }) => count + (accessibility.kind === 'plain' ? 4 : 6),
    0,
  );
  if (!Number.isSafeInteger(operationCount) || operationCount > limits.maxOperationsPerStream) {
    resourceLimit(
      'Positioned image export exceeds the PDF operation limit',
      'operations',
      limits.maxOperationsPerStream,
      operationCount,
    );
  }
}

function shallowPdfValueMatches(left: unknown, right: unknown): boolean {
  if (left instanceof PDFRef || right instanceof PDFRef) {
    return left instanceof PDFRef && right instanceof PDFRef
      && referenceKey(left) === referenceKey(right);
  }
  if (left instanceof PDFArray || right instanceof PDFArray) {
    if (!(left instanceof PDFArray) || !(right instanceof PDFArray) || left.size() !== right.size()) {
      return false;
    }
    return left.asArray().every((value, index) => shallowPdfValueMatches(value, right.get(index)));
  }
  if (left instanceof PDFDict || right instanceof PDFDict) {
    if (!(left instanceof PDFDict) || !(right instanceof PDFDict)) return false;
    const leftEntries = left.entries().sort(([first], [second]) => first.asString().localeCompare(second.asString()));
    const rightEntries = right.entries().sort(([first], [second]) => first.asString().localeCompare(second.asString()));
    return leftEntries.length === rightEntries.length && leftEntries.every(([key, value], index) => {
      const rightEntry = rightEntries[index];
      return rightEntry !== undefined
        && key.asString() === rightEntry[0].asString()
        && shallowPdfValueMatches(value, rightEntry[1]);
    });
  }
  if (left instanceof PDFRawStream || right instanceof PDFRawStream) {
    return left instanceof PDFRawStream && right instanceof PDFRawStream
      && sameBytes(left.contents, right.contents)
      && shallowPdfValueMatches(left.dict, right.dict);
  }
  if (left instanceof PDFHexString || left instanceof PDFString) {
    return (right instanceof PDFHexString || right instanceof PDFString)
      && left.decodeText() === right.decodeText();
  }
  return String(left) === String(right);
}

function structureElementReferences(
  document: PDFDocument,
  limits: EngineLimits,
): ReadonlyMap<string, Readonly<{ reference: PDFRef; dictionary: PDFDict }>> {
  const root = resolvePdfObject(document, document.catalog.get(PDFName.of('StructTreeRoot')));
  if (!(root instanceof PDFDict)) return unsupportedTaggedImage('uninspectableStructureTree');
  const elements = new Map<string, Readonly<{ reference: PDFRef; dictionary: PDFDict }>>();
  const visitedDirect = new WeakSet<PDFDict>();
  let visits = 0;
  const maximumVisits = Math.max(1, Math.min(limits.maxOperationsPerStream, limits.maxObjects * 8));
  const visit = (raw: unknown, depth: number): void => {
    visits += 1;
    if (visits > maximumVisits || depth > limits.maxNestingDepth) {
      return unsupportedTaggedImage('uninspectableStructureTree');
    }
    const value = resolvePdfObject(document, raw);
    if (value instanceof PDFArray) {
      for (const child of value.asArray()) visit(child, depth + 1);
      return;
    }
    if (!(value instanceof PDFDict)) return;
    const typeValue = resolvePdfObject(document, value.get(PDFName.of('Type')));
    const isElement = typeValue instanceof PDFName
      ? typeValue.decodeText() === 'StructElem'
      : value.get(PDFName.of('S')) !== undefined;
    if (!isElement) return;
    if (raw instanceof PDFRef) elements.set(referenceKey(raw), Object.freeze({ reference: raw, dictionary: value }));
    else if (visitedDirect.has(value)) return unsupportedTaggedImage('uninspectableStructureTree');
    visitedDirect.add(value);
    const kids = value.get(PDFName.of('K'));
    if (kids !== undefined) visit(kids, depth + 1);
  };
  const kids = root.get(PDFName.of('K'));
  if (kids === undefined) return unsupportedTaggedImage('uninspectableStructureTree');
  visit(kids, 0);
  return elements;
}

async function assertAccessibleStructure(
  sourceStore: ObjectStore,
  candidateStore: ObjectStore,
  expectations: StructureExpectations,
  limits: EngineLimits,
): Promise<void> {
  const sourceDocument = sourceStore[OBJECT_STORE_ANALYSIS_ACCESS]().document;
  const candidateDocument = candidateStore[OBJECT_STORE_ANALYSIS_ACCESS]().document;
  const sourceRoot = resolvePdfObject(sourceDocument, sourceDocument.catalog.get(PDFName.of('StructTreeRoot')));
  const candidateRoot = resolvePdfObject(candidateDocument, candidateDocument.catalog.get(PDFName.of('StructTreeRoot')));
  if (expectations.figures.length === 0) {
    if (sourceRoot === undefined && candidateRoot === undefined) return;
  }
  if (!(sourceRoot instanceof PDFDict) || !(candidateRoot instanceof PDFDict)) {
    outputValidationFailure('Meaningful image output is missing its structure tree');
  }
  if (!shallowPdfValueMatches(sourceRoot, candidateRoot)) {
    outputValidationFailure('Positioned image output changed the structure-tree root');
  }

  const sourceTreeEntries = readParentTreeEntries(sourceDocument, limits);
  const candidateTreeEntries = readParentTreeEntries(candidateDocument, limits);
  if (
    sourceTreeEntries.size !== candidateTreeEntries.size
    || [...sourceTreeEntries.keys()].some((key) => !candidateTreeEntries.has(key))
  ) outputValidationFailure('Meaningful image output changed parent-tree keys');

  const modifiedParents = new Map(
    expectations.parents.map((expectation) => [referenceKey(expectation.reference), expectation]),
  );
  const sourceElements = structureElementReferences(sourceDocument, limits);
  for (const [key, { reference, dictionary: sourceElement }] of sourceElements) {
    const candidateElement = candidateDocument.context.lookup(reference);
    if (!(candidateElement instanceof PDFDict)) {
      outputValidationFailure('Meaningful image output removed an existing structure element');
    }
    const sourceEntries = sourceElement.entries()
      .filter(([name]) => name.asString() !== '/K')
      .sort(([first], [second]) => first.asString().localeCompare(second.asString()));
    const candidateEntries = candidateElement.entries()
      .filter(([name]) => name.asString() !== '/K')
      .sort(([first], [second]) => first.asString().localeCompare(second.asString()));
    if (
      sourceEntries.length !== candidateEntries.length
      || sourceEntries.some(([name, value], index) => {
        const candidateEntry = candidateEntries[index];
        return candidateEntry === undefined
          || name.asString() !== candidateEntry[0].asString()
          || !shallowPdfValueMatches(value, candidateEntry[1]);
      })
    ) outputValidationFailure('Meaningful image output changed an existing structure link');

    const sourceKids = sourceElement.get(PDFName.of('K'));
    const candidateKids = candidateElement.get(PDFName.of('K'));
    const expectedParent = modifiedParents.get(key);
    if (expectedParent === undefined) {
      if (!shallowPdfValueMatches(sourceKids, candidateKids)) {
        outputValidationFailure('Meaningful image output changed existing structure children');
      }
      continue;
    }
    if (candidateKids === undefined) outputValidationFailure('Meaningful image output removed structure children');
    const resolvedKids = resolvePdfObject(candidateDocument, candidateKids);
    const children = resolvedKids instanceof PDFArray ? resolvedKids.asArray() : [candidateKids];
    if (
      children.length !== expectedParent.children.length
      || expectedParent.children.some((child, index) => !shallowPdfValueMatches(child, children[index]))
    ) outputValidationFailure('Meaningful image output changed existing sibling order');
  }

  const changedParentTree = new Map(
    expectations.parentTree.map((expectation) => [expectation.key, expectation]),
  );
  for (const [key, sourceValue] of sourceTreeEntries) {
    const candidateValue = candidateTreeEntries.get(key);
    if (candidateValue === undefined) outputValidationFailure('Meaningful image output lost a parent-tree entry');
    const expectedPage = changedParentTree.get(key);
    if (expectedPage === undefined) {
      if (!shallowPdfValueMatches(sourceValue, candidateValue)) {
        outputValidationFailure('Meaningful image output changed an unrelated parent-tree entry');
      }
      continue;
    }
    const sourceArray = resolvePdfObject(sourceDocument, sourceValue);
    const candidateArray = resolvePdfObject(candidateDocument, candidateValue);
    if (!(sourceArray instanceof PDFArray) || !(candidateArray instanceof PDFArray)) {
      outputValidationFailure('Meaningful image output has an invalid page parent-tree array');
    }
    if (
      sourceArray.size() !== expectedPage.originalEntries.length
      || candidateArray.size() < expectedPage.originalEntries.length
      || expectedPage.originalEntries.some((entry, index) =>
        !shallowPdfValueMatches(entry, candidateArray.get(index)))
    ) outputValidationFailure('Meaningful image output changed an existing MCID mapping');
    for (const { placement, reference } of expectedPage.figures) {
      const accessibility = placement.accessibility;
      if (
        accessibility.kind !== 'meaningful'
        || !(candidateArray.get(accessibility.mcid) instanceof PDFRef)
        || referenceKey(candidateArray.get(accessibility.mcid) as PDFRef) !== referenceKey(reference)
      ) outputValidationFailure('Meaningful image MCID does not resolve through the page parent tree');
    }
    const lastMcid = Math.max(...expectedPage.figures.map(({ placement }) => {
      const accessibility = placement.accessibility;
      return accessibility.kind === 'meaningful' ? accessibility.mcid : -1;
    }));
    if (candidateArray.size() !== lastMcid + 1) {
      outputValidationFailure('Meaningful image parent-tree array has an unexpected size');
    }
    for (let index = expectedPage.originalEntries.length; index < candidateArray.size(); index += 1) {
      const isFigureMcid = expectedPage.figures.some(({ placement }) =>
        placement.accessibility.kind === 'meaningful'
        && placement.accessibility.mcid === index);
      if (!isFigureMcid && candidateArray.get(index) !== PDFNull) {
        outputValidationFailure('Meaningful image output occupied an unrelated MCID mapping');
      }
    }
  }

  for (const { placement, reference } of expectations.figures) {
    const accessibility = placement.accessibility;
    if (accessibility.kind !== 'meaningful') {
      outputValidationFailure('Meaningful image output contains an invalid figure plan');
    }
    const figure = candidateDocument.context.lookup(reference);
    if (!(figure instanceof PDFDict)) outputValidationFailure('Meaningful image output is missing its Figure element');
    if (
      figure.lookupMaybe(PDFName.of('Type'), PDFName)?.decodeText() !== 'StructElem'
      || figure.lookupMaybe(PDFName.of('S'), PDFName)?.decodeText() !== 'Figure'
      || figure.get(PDFName.of('P'))?.toString() !== accessibility.anchor.parentRef.toString()
      || figure.get(PDFName.of('Pg'))?.toString()
        !== candidateDocument.getPage(placement.placement.pageIndex).ref.toString()
      || figure.lookupMaybe(PDFName.of('K'), PDFNumber)?.asNumber() !== accessibility.mcid
    ) outputValidationFailure('Meaningful image Figure links do not match the requested position');
    const description = figure.lookupMaybe(PDFName.of('Alt'), PDFString, PDFHexString);
    if (description?.decodeText() !== accessibility.alt) {
      outputValidationFailure('Meaningful image Figure description does not match the request');
    }
    const anchorId = `image-anchor-v1:${placement.placement.pageIndex}:${referenceKey(accessibility.anchor.parentRef)}:${referenceKey(reference)}`;
    const resolved = resolveReadingAnchor(candidateStore, placement.placement.pageIndex, anchorId);
    if (
      resolved === null
      || referenceKey(resolved.parentRef) !== referenceKey(accessibility.anchor.parentRef)
      || referenceKey(resolved.siblingRef) !== referenceKey(reference)
    ) outputValidationFailure('Meaningful image structure and MCID mappings do not resolve bidirectionally');
  }
  const capabilities = inspectImageCapabilities(
    candidateStore,
    await detectDocumentPolicy(candidateStore),
  );
  for (const { placement, reference } of expectations.figures) {
    const accessibility = placement.accessibility;
    if (accessibility.kind !== 'meaningful') continue;
    const capability = capabilities[placement.placement.pageIndex];
    const expectedAnchorId = `image-anchor-v1:${placement.placement.pageIndex}:${referenceKey(accessibility.anchor.parentRef)}:${referenceKey(reference)}`;
    if (
      capability?.kind !== 'tagged'
      || !capability.anchors.some(({ id }) => id === expectedAnchorId)
    ) outputValidationFailure('Reopened structure inspection did not recover the inserted Figure');
  }
}

async function assertPositionedImageContent(
  sourceStore: ObjectStore,
  store: ObjectStore,
  placements: readonly PreparedImage[],
  structure: StructureExpectations,
  limits: EngineLimits,
): Promise<void> {
  const { document } = store[OBJECT_STORE_ANALYSIS_ACCESS]();
  const expectedDocument = await PDFDocument.create();
  const expectedImages = new Map<string, EmbeddedImage[]>();
  const expectedImage = async (prepared: PreparedImage): Promise<PDFImage> => {
    const { placement, key } = prepared;
    const bucket = expectedImages.get(key) ?? [];
    const existing = bucket.find(({ format, bytes }) =>
      format === placement.format && sameBytes(bytes, placement.bytes));
    if (existing !== undefined) return existing.image;
    const image = await (placement.format === 'png'
      ? expectedDocument.embedPng(new Uint8Array(placement.bytes))
      : expectedDocument.embedJpg(new Uint8Array(placement.bytes)));
    await image.embed();
    bucket.push(Object.freeze({
      format: placement.format,
      bytes: new Uint8Array(placement.bytes),
      image,
    }));
    expectedImages.set(key, bucket);
    return image;
  };

  for (let pageIndex = 0; pageIndex < document.getPageCount(); pageIndex += 1) {
    const pagePlacements = placements.filter(({ placement }) => placement.pageIndex === pageIndex);
    if (pagePlacements.length === 0) continue;
    const pageStreams = store.listPageStreams(pageIndex).filter(({ path }) =>
      path.length === 1 && path[0]?.kind === 'pageContents');
    const appended = pageStreams[pageStreams.length - 1];
    if (appended === undefined) {
      outputValidationFailure('Positioned image output is missing its appended drawing stream');
    }

    let operations: readonly ContentOperation[];
    try {
      operations = tokeniseContentStream(appended.decodedBytes, limits);
    } catch {
      outputValidationFailure('Positioned image output contains an unreadable drawing stream');
    }
    const page = document.getPage(pageIndex);
    const xObjects = page.node.Resources()?.lookupMaybe(PDFName.of('XObject'), PDFDict);
    let cursor = 0;
    const nextOperation = (operator: string, operandCount: number): ContentOperation => {
      const operation = operations[cursor];
      if (operation?.operator !== operator || operation.operands.length !== operandCount) {
        outputValidationFailure('Positioned image output drawing operators are missing or malformed');
      }
      cursor += 1;
      return operation;
    };
    for (const prepared of pagePlacements) {
      const { placement } = prepared;
      const accessibility = prepared.accessibility;
      if (accessibility.kind === 'decorative') {
        const begin = nextOperation('BMC', 1);
        if (begin.operands[0]?.kind !== 'name' || begin.operands[0].value !== 'Artifact') {
          outputValidationFailure('Decorative image is not marked as an Artifact');
        }
      } else if (accessibility.kind === 'meaningful') {
        const begin = nextOperation('BDC', 2);
        const tag = begin.operands[0];
        const properties = begin.operands[1];
        if (
          tag?.kind !== 'name'
          || tag.value !== 'Figure'
          || properties?.kind !== 'dictionary'
          || properties.entries.length !== 1
          || properties.entries[0]?.[0].value !== 'MCID'
          || properties.entries[0]?.[1].kind !== 'number'
          || properties.entries[0][1].value !== accessibility.mcid
        ) outputValidationFailure('Meaningful image marked content has an unexpected tag or MCID');
      }

      nextOperation('q', 0);
      const transform = nextOperation('cm', 6);
      const draw = nextOperation('Do', 1);
      nextOperation('Q', 0);
      if (
        !transform.operands.every((operand) => operand.kind === 'number')
        || draw.operands[0]?.kind !== 'name'
      ) outputValidationFailure('Positioned image output drawing operands are malformed');

      const expectedMatrix = multiply(
        canonicalToPdf(pageSpace(page)),
        [
          placement.bounds.width,
          0,
          0,
          placement.bounds.height,
          placement.bounds.x,
          placement.bounds.y,
        ],
      );
      const actualMatrix = transform.operands.map((operand) =>
        operand.kind === 'number' ? operand.value : Number.NaN);
      if (!expectedMatrix.every((value, matrixIndex) =>
        closeEnough(actualMatrix[matrixIndex]!, value))) {
        outputValidationFailure('Positioned image output drawing transform does not match its requested placement');
      }

      const resourceName = draw.operands[0].value;
      const imageEntry = xObjects?.lookupMaybe(PDFName.of(resourceName), PDFStream);
      if (
        !(imageEntry instanceof PDFRawStream)
        || imageEntry.dict.lookupMaybe(PDFName.of('Subtype'), PDFName)?.asString() !== '/Image'
      ) {
        outputValidationFailure('Positioned image output does not reference its image resource');
      }
      const embeddedImage = imageEntry;
      const dimensions = parsePositionedImageDimensions(placement.bytes, placement.format);
      if (
        embeddedImage.dict.lookupMaybe(PDFName.of('Width'), PDFNumber)?.asNumber() !== dimensions.width
        || embeddedImage.dict.lookupMaybe(PDFName.of('Height'), PDFNumber)?.asNumber() !== dimensions.height
      ) {
        outputValidationFailure('Positioned image output image dimensions do not match the requested image');
      }
      const expected = await expectedImage(prepared);
      const imageMismatch = pdfObjectMismatch(
        expectedDocument,
        expected.ref,
        document,
        embeddedImage,
      );
      if (imageMismatch !== null) {
        outputValidationFailure(`Positioned image output embedded content does not match the requested image (${imageMismatch})`);
      }

      if (accessibility.kind !== 'plain') nextOperation('EMC', 0);
    }
    if (cursor !== operations.length) {
      outputValidationFailure('Positioned image output has an unexpected number of drawing operations');
    }
  }
  await assertAccessibleStructure(sourceStore, store, structure, limits);
}

function isolatePageXObjectResources(document: PDFDocument, pageIndex: number): void {
  const page = document.getPage(pageIndex);
  const resourceEntry = page.node.getInheritableAttribute(PDFName.of('Resources'));
  const inheritedResources = document.context.lookupMaybe(resourceEntry, PDFDict);
  if (resourceEntry !== undefined && inheritedResources === undefined) {
    malformed('Page resources are not a PDF dictionary');
  }
  const resources = inheritedResources?.clone(document.context) ?? PDFDict.withContext(document.context);
  const xObjectEntry = resources.get(PDFName.of('XObject'));
  const inheritedXObjects = resources.lookupMaybe(PDFName.of('XObject'), PDFDict);
  if (xObjectEntry !== undefined && inheritedXObjects === undefined) {
    malformed('Page XObject resources are not a PDF dictionary');
  }
  resources.set(
    PDFName.of('XObject'),
    inheritedXObjects?.clone(document.context) ?? PDFDict.withContext(document.context),
  );
  page.node.set(PDFName.of('Resources'), resources);
}

function authorisedBoundsByPage(
  images: readonly PreparedImage[],
): ReadonlyMap<number, CanonicalBounds> {
  const edges = new Map<number, { left: number; bottom: number; right: number; top: number }>();
  for (const { placement } of images) {
    const { x, y, width, height } = placement.bounds;
    const right = x + width;
    const top = y + height;
    const bounds = edges.get(placement.pageIndex);
    edges.set(placement.pageIndex, bounds === undefined
      ? { left: x, bottom: y, right, top }
      : {
          left: Math.min(bounds.left, x),
          bottom: Math.min(bounds.bottom, y),
          right: Math.max(bounds.right, right),
          top: Math.max(bounds.top, top),
        });
  }
  return new Map([...edges].map(([pageIndex, bounds]) => {
    const width = bounds.right - bounds.left;
    const height = bounds.top - bounds.bottom;
    if (!Number.isFinite(width) || !Number.isFinite(height)) {
      malformed('Positioned image group bounds must be finite');
    }
    return [pageIndex, Object.freeze({
      x: bounds.left,
      y: bounds.bottom,
      width,
      height,
    })];
  }));
}

function prepareImages(
  placements: readonly PositionedImage[],
  document: PDFDocument,
  limits: EngineLimits,
): readonly PreparedImageBase[] {
  if (!Array.isArray(placements) || placements.length === 0) {
    malformed('At least one positioned image is required');
  }

  let totalEncodedBytes = 0;
  let totalPixels = 0;
  const prepared: PreparedImageBase[] = [];
  const uniqueImages = new Map<string, PdfImageKey[]>();
  for (const placement of placements) {
    if (
      placement === null || typeof placement !== 'object' ||
      !Number.isSafeInteger(placement.pageIndex) ||
      placement.pageIndex < 0 || placement.pageIndex >= document.getPageCount()
    ) malformed('Positioned image page index is outside the open document');
    if (placement.format !== 'png' && placement.format !== 'jpeg') {
      malformed('Positioned image format must be PNG or JPEG');
    }
    if (!(placement.bytes instanceof Uint8Array) || placement.bytes.byteLength === 0) {
      malformed('Positioned image bytes must be a non-empty byte array');
    }
    validateBounds(placement.bounds);
    if (placement.bytes.byteLength > limits.maxFileBytes) {
      resourceLimit(
        'Positioned image exceeds the encoded byte limit',
        'fileBytes',
        limits.maxFileBytes,
        placement.bytes.byteLength,
      );
    }
    const dimensions = parsePositionedImageDimensions(placement.bytes, placement.format);
    if (dimensions.pixels > limits.maxImagePixels) {
      resourceLimit(
        'Positioned image exceeds the pixel limit',
        'imagePixels',
        limits.maxImagePixels,
        dimensions.pixels,
      );
    }
    const key = imageKey(placement.format, placement.bytes);
    const bucket = uniqueImages.get(key) ?? [];
    const isNewImage = !bucket.some(({ format, bytes }) =>
      format === placement.format && sameBytes(bytes, placement.bytes));
    if (isNewImage) {
      bucket.push({ format: placement.format, bytes: placement.bytes });
      uniqueImages.set(key, bucket);
      totalEncodedBytes += placement.bytes.byteLength;
      if (!Number.isSafeInteger(totalEncodedBytes) || totalEncodedBytes > limits.maxFileBytes) {
        resourceLimit(
          'Positioned images exceed the aggregate encoded byte limit',
          'fileBytes',
          limits.maxFileBytes,
          totalEncodedBytes,
        );
      }
      totalPixels += dimensions.pixels;
      if (!Number.isSafeInteger(totalPixels) || totalPixels > limits.maxImagePixels) {
        resourceLimit(
          'Positioned images exceed the aggregate pixel limit',
          'imagePixels',
          limits.maxImagePixels,
          totalPixels,
        );
      }
    }
    prepared.push(Object.freeze({
      placement,
      key,
    }));
  }
  return Object.freeze(prepared);
}

function placementMatrix(page: ReturnType<PDFDocument['getPage']>, bounds: CanonicalBounds): Matrix {
  try {
    const matrix = multiply(canonicalToPdf(pageSpace(page)), [
      bounds.width,
      0,
      0,
      bounds.height,
      bounds.x,
      bounds.y,
    ]);
    if (matrix.some((value) => !Number.isFinite(value))) {
      malformed('Positioned image transform is not finite');
    }
    return matrix;
  } catch (error) {
    if (error instanceof AmbiguousTransformError) {
      throw new PdfEngineError(
        'UNSUPPORTED_DOCUMENT',
        'Page geometry cannot be used for positioned image export',
        { reason: error.message },
      );
    }
    throw error;
  }
}

/**
 * Composes placed images on a fresh copy of the currently validated document bytes.
 * The supplied bytes and placements are never mutated or retained.
 */
export async function composePositionedImages(
  sourceBytes: Uint8Array,
  placements: readonly PositionedImage[],
  limits: EngineLimits,
  validator: PositionedImageValidator,
): Promise<Uint8Array> {
  const sourceStore = await ObjectStore.open(sourceBytes, limits);
  const store = await ObjectStore.open(sourceBytes, limits);
  const { document } = store[OBJECT_STORE_ANALYSIS_ACCESS]();
  const sourcePolicy = await detectDocumentPolicy(sourceStore);
  const originalObjectCount = document.context.enumerateIndirectObjects().length;
  const base = prepareImages(placements, document, limits);
  const classified = prepareAccessibility(sourceStore, sourcePolicy, base);
  assertImageOperationCount(classified, limits);
  const tagged = applyAccessibleStructure(store, classified, limits);
  const prepared = tagged.placements;
  const structure = tagged.expectations;
  const uniqueImageKeys = new Map<string, PdfImageKey[]>();
  let uniqueImageCount = 0;
  for (const { placement, key } of prepared) {
    const bucket = uniqueImageKeys.get(key) ?? [];
    if (!bucket.some(({ format, bytes }) =>
      format === placement.format && sameBytes(bytes, placement.bytes))) {
      bucket.push({ format: placement.format, bytes: placement.bytes });
      uniqueImageCount += 1;
      uniqueImageKeys.set(key, bucket);
    }
  }
  const contentPageCount = new Set(prepared.map(({ placement }) => placement.pageIndex)).size;
  const figureCount = structure.figures.length;
  const minimumOutputObjects = originalObjectCount + uniqueImageCount + contentPageCount + figureCount;
  if (minimumOutputObjects > limits.maxObjects) {
    resourceLimit(
      'Positioned image export would exceed the PDF object limit',
      'indirectObjects',
      limits.maxObjects,
      minimumOutputObjects,
    );
  }
  const embedded = new Map<string, EmbeddedImage[]>();
  const resourceNames = new Map<number, Map<PDFImage, string>>();

  for (const { placement, key, accessibility } of prepared) {
    const cached = embedded.get(key)?.find(({ format, bytes }) =>
      format === placement.format && sameBytes(bytes, placement.bytes));
    let image = cached?.image;
    if (image === undefined) {
      try {
        image = await (placement.format === 'png'
          ? document.embedPng(new Uint8Array(placement.bytes))
          : document.embedJpg(new Uint8Array(placement.bytes)));
      } catch {
        malformed(`Positioned ${placement.format.toUpperCase()} image could not be decoded`);
      }
    }
    if (cached === undefined) {
      const copies = embedded.get(key) ?? [];
      copies.push(Object.freeze({
        format: placement.format,
        bytes: new Uint8Array(placement.bytes),
        image,
      }));
      embedded.set(key, copies);
    }
    let pageResources = resourceNames.get(placement.pageIndex);
    if (pageResources === undefined) {
      pageResources = new Map();
      resourceNames.set(placement.pageIndex, pageResources);
    }
    let resourceName = pageResources.get(image);
    if (resourceName === undefined) {
      const page = document.getPage(placement.pageIndex);
      isolatePageXObjectResources(document, placement.pageIndex);
      resourceName = page.node.newXObject('M0Image', image.ref).decodeText();
      pageResources.set(image, resourceName);
    }
    const matrix = placementMatrix(document.getPage(placement.pageIndex), placement.bounds);
    const operators: PDFOperator[] = [];
    if (accessibility.kind === 'decorative') {
      operators.push(beginMarkedContent('Artifact'));
    } else if (accessibility.kind === 'meaningful') {
      const properties = PDFDict.withContext(document.context);
      properties.set(PDFName.of('MCID'), PDFNumber.of(accessibility.mcid));
      operators.push(PDFOperator.of(PDFOperatorNames.BeginMarkedContentSequence, [
        PDFName.of('Figure'),
        properties as unknown as PDFArray,
      ]));
    }
    operators.push(
      pushGraphicsState(),
      concatTransformationMatrix(...matrix),
      drawObject(resourceName),
      popGraphicsState(),
    );
    if (accessibility.kind !== 'plain') operators.push(endMarkedContent());
    document.getPage(placement.pageIndex).pushOperators(...operators);
  }

  const outputObjectCount = document.context.enumerateIndirectObjects().length;
  if (outputObjectCount > limits.maxObjects) {
    resourceLimit(
      'Positioned image export would exceed the PDF object limit',
      'indirectObjects',
      limits.maxObjects,
      outputObjectCount,
    );
  }

  const bytes = await store.serialiseCandidate();
  if (bytes.byteLength > limits.maxFileBytes) {
    resourceLimit(
      'Positioned image export exceeds the PDF byte limit',
      'fileBytes',
      limits.maxFileBytes,
      bytes.byteLength,
    );
  }
  const reopened = await ObjectStore.open(bytes, limits);
  const reopenedDocument = reopened[OBJECT_STORE_ANALYSIS_ACCESS]().document;
  if (reopenedDocument.getPageCount() !== document.getPageCount()) {
    throw new PdfEngineError('VALIDATION_FAILURE', 'Image export changed the page count');
  }
  assertSameMetadata(document, reopenedDocument);
  assertSamePolicy(sourcePolicy, await detectDocumentPolicy(reopened));
  await assertPositionedImageContent(sourceStore, reopened, prepared, structure, limits);
  for (const [pageIndex, bounds] of authorisedBoundsByPage(prepared)) {
    const expectation: MutationExpectation = Object.freeze({
      pageIndex,
      targetBounds: bounds,
      authorisedBounds: bounds,
      oldText: '',
      newText: '',
      expectedOldTextOutsideTarget: 0,
    });
    let evidence: RuntimeValidationEvidence;
    try {
      evidence = await validator(sourceBytes, bytes, expectation);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown runtime validation failure';
      throw new PdfEngineError('VALIDATION_FAILURE', 'Positioned image output could not be validated', {
        cause: message.slice(0, 256),
      });
    }
    if (!evidence.valid) {
      const cause = evidence.error?.details?.cause;
      throw new PdfEngineError('VALIDATION_FAILURE', 'Positioned image output failed runtime validation', {
        cause: typeof cause === 'string' ? cause : evidence.checks.join(','),
      });
    }
  }
  return bytes;
}
