/**
 * `@filecoin-project/car`: strict CARv1 header DAG-CBOR codec, section framing,
 * fast streaming reader, incremental push-based block indexer, and writer.
 *
 * @see https://ipld.io/specs/transport/car/carv1/
 * @module
 */

export { CarError, type CarErrorCode } from './errors.ts'
export {
  type CarHeader,
  carHeaderLength,
  DEFAULT_MAX_HEADER_BYTES,
  decodeCarHeader,
  decodeCarHeaderBody,
  encodeCarHeader,
} from './header.ts'
export {
  type CarIndexEntry,
  CarIndexer,
  type CarIndexerOptions,
} from './indexer.ts'
export {
  type CarByteSource,
  type CarReader,
  type CarReadOptions,
  decodeCar,
  openCar,
  readCar,
} from './reader.ts'
export {
  type CarBlock,
  type CarBlockInput,
  carSectionLength,
  DEFAULT_MAX_SECTION_BYTES,
  encodeCarSection,
  encodeCarSectionHeader,
  readCarVarint,
  writeCarSection,
} from './section.ts'
export { carByteLength, encodeCar, writeCar } from './writer.ts'
