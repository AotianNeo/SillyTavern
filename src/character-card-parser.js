import fs from 'node:fs';
import { Buffer } from 'node:buffer';

import { crc32 } from 'crc';

const IEND_CHUNK = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82]);

/**
 * Ensures input binary data is viewed as a Node Buffer without copying.
 * @param {Buffer|Uint8Array} image Input image data
 * @returns {Buffer} Buffer view over the image bytes
 */
function toBuffer(image) {
    if (Buffer.isBuffer(image)) {
        return image;
    }
    if (ArrayBuffer.isView(image)) {
        return Buffer.from(image.buffer, image.byteOffset, image.byteLength);
    }
    return Buffer.from(image);
}

/**
 * Validates the 8-byte PNG signature.
 * @param {Buffer} buf Buffer starting at byte 0 of the file
 */
function assertPngSignature(buf) {
    if (buf.length < 8
        || buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4E || buf[3] !== 0x47
        || buf[4] !== 0x0D || buf[5] !== 0x0A || buf[6] !== 0x1A || buf[7] !== 0x0A) {
        throw new Error('Invalid .png file header');
    }
}

/**
 * Encodes a PNG tEXt chunk (length + type + keyword\0text + CRC32).
 * @param {string} keyword Latin-1 chunk keyword
 * @param {string} text Latin-1 chunk text payload
 * @returns {Buffer} Complete encoded PNG chunk
 */
function encodeTextChunk(keyword, text) {
    const keyLen = Buffer.byteLength(keyword, 'latin1');
    const textLen = Buffer.byteLength(text, 'latin1');
    const dataLen = keyLen + 1 + textLen;
    const chunk = Buffer.allocUnsafe(12 + dataLen);

    chunk.writeUInt32BE(dataLen, 0);
    chunk.write('tEXt', 4, 4, 'ascii');
    chunk.write(keyword, 8, keyLen, 'latin1');
    chunk[8 + keyLen] = 0;
    chunk.write(text, 8 + keyLen + 1, textLen, 'latin1');

    const crc = crc32(chunk.subarray(4, 8 + dataLen)) >>> 0;
    chunk.writeUInt32BE(crc, 8 + dataLen);
    return chunk;
}

/**
 * Checks whether a tEXt chunk payload belongs to a character card keyword ('ccv3' or 'chara').
 * @param {Buffer} buf PNG buffer
 * @param {number} dataStart Start offset of tEXt chunk payload
 * @param {number} dataEnd End offset of tEXt chunk payload
 * @returns {{ keyword: 'ccv3'|'chara', textStart: number } | null} Match info or null
 */
function matchCardTextKeyword(buf, dataStart, dataEnd) {
    const nullIdx = buf.indexOf(0, dataStart);
    const hasNull = nullIdx !== -1 && nullIdx < dataEnd;
    const kwEnd = hasNull ? nullIdx : dataEnd;
    const kwLen = kwEnd - dataStart;

    if (kwLen !== 4 && kwLen !== 5) {
        return null;
    }

    const keyword = buf.toString('latin1', dataStart, kwEnd).toLowerCase();
    if (keyword === 'ccv3' || keyword === 'chara') {
        return {
            keyword,
            textStart: hasNull ? kwEnd + 1 : dataEnd,
        };
    }
    return null;
}

/**
 * Reads up to `length` bytes from a file handle starting at `position`.
 * @param {fs.promises.FileHandle} fh Open file handle
 * @param {Buffer} buffer Target buffer
 * @param {number} offset Offset in target buffer
 * @param {number} length Number of bytes to read
 * @param {number} position Byte offset in file
 * @returns {Promise<number>} Total bytes read
 */
async function readExact(fh, buffer, offset, length, position) {
    let totalRead = 0;
    while (totalRead < length) {
        const { bytesRead } = await fh.read(buffer, offset + totalRead, length - totalRead, position + totalRead);
        if (bytesRead === 0) {
            break;
        }
        totalRead += bytesRead;
    }
    return totalRead;
}

/**
 * Writes Character metadata to a PNG image buffer.
 * Zero-reencode splicer: copies non-card chunks verbatim with original CRCs intact.
 * @param {Buffer} image PNG image buffer
 * @param {string} data Character data to write
 * @returns {Buffer} PNG image buffer with metadata
 */
export const write = (image, data) => {
    const buf = toBuffer(image);
    assertPngSignature(buf);

    /** @type {Buffer[]} */
    const parts = [];
    let spanStart = 0;
    let offset = 8;
    let isFirst = true;
    let ended = false;

    while (offset + 8 <= buf.length) {
        const len = buf.readUInt32BE(offset);
        const type = buf.toString('ascii', offset + 4, offset + 8);

        if (isFirst) {
            if (type !== 'IHDR') {
                throw new Error('IHDR header missing');
            }
            isFirst = false;
        }

        if (type === 'IEND') {
            if (offset > spanStart) {
                parts.push(buf.subarray(spanStart, offset));
            }
            ended = true;
            break;
        }

        const chunkEnd = offset + 12 + len;
        if (chunkEnd > buf.length) {
            break;
        }

        if (type === 'tEXt') {
            const match = matchCardTextKeyword(buf, offset + 8, offset + 8 + len);
            if (match !== null) {
                if (offset > spanStart) {
                    parts.push(buf.subarray(spanStart, offset));
                }
                spanStart = chunkEnd;
            }
        }

        offset = chunkEnd;
    }

    if (!ended) {
        throw new Error('.png file ended prematurely: no IEND header was found');
    }

    // Add new v2 chunk before the IEND chunk
    const base64EncodedV2 = Buffer.from(data, 'utf8').toString('base64');
    parts.push(encodeTextChunk('chara', base64EncodedV2));

    // Try adding v3 chunk before the IEND chunk
    try {
        const v3Data = JSON.parse(data);
        v3Data.spec = 'chara_card_v3';
        v3Data.spec_version = '3.0';

        const base64EncodedV3 = Buffer.from(JSON.stringify(v3Data), 'utf8').toString('base64');
        parts.push(encodeTextChunk('ccv3', base64EncodedV3));
    } catch {
        // Ignore errors when adding v3 chunk
    }

    parts.push(IEND_CHUNK);
    return Buffer.concat(parts);
};

/**
 * Reads Character metadata from a PNG image buffer.
 * Supports both V2 (chara) and V3 (ccv3). V3 (ccv3) takes precedence.
 * @param {Buffer} image PNG image buffer
 * @returns {string} Character data
 */
export const read = (image) => {
    const buf = toBuffer(image);
    assertPngSignature(buf);

    let offset = 8;
    let isFirst = true;
    let ended = false;
    let textChunkCount = 0;
    /** @type {Buffer | null} */
    let ccv3Data = null;
    /** @type {Buffer | null} */
    let charaData = null;

    while (offset + 8 <= buf.length) {
        const len = buf.readUInt32BE(offset);
        const type = buf.toString('ascii', offset + 4, offset + 8);

        if (isFirst) {
            if (type !== 'IHDR') {
                throw new Error('IHDR header missing');
            }
            isFirst = false;
        }

        if (type === 'IEND') {
            ended = true;
            break;
        }

        const chunkEnd = offset + 12 + len;
        if (chunkEnd > buf.length) {
            break;
        }

        if (type === 'tEXt') {
            textChunkCount++;
            const dataStart = offset + 8;
            const dataEnd = dataStart + len;
            const match = matchCardTextKeyword(buf, dataStart, dataEnd);
            if (match !== null) {
                const payload = buf.subarray(match.textStart, dataEnd);
                if (payload.indexOf(0) !== -1) {
                    throw new Error('Invalid NULL character found. 0x00 character is not permitted in tEXt content');
                }
                if (match.keyword === 'ccv3' && ccv3Data === null) {
                    ccv3Data = payload;
                } else if (match.keyword === 'chara' && charaData === null) {
                    charaData = payload;
                }
            }
        }

        offset = chunkEnd;
    }

    if (!ended) {
        throw new Error('.png file ended prematurely: no IEND header was found');
    }

    if (textChunkCount === 0) {
        console.error('PNG metadata does not contain any text chunks.');
        throw new Error('No PNG metadata.');
    }

    if (ccv3Data !== null) {
        return Buffer.from(ccv3Data.toString('latin1'), 'base64').toString('utf8');
    }

    if (charaData !== null) {
        return Buffer.from(charaData.toString('latin1'), 'base64').toString('utf8');
    }

    console.error('PNG metadata does not contain any character data.');
    throw new Error('No PNG metadata.');
};

/**
 * Parses a card image and returns the character metadata.
 * For PNG files, reads only chunk headers and card tEXt payloads via positional I/O,
 * skipping IDAT pixel chunks without reading them from disk.
 * @param {string} cardUrl Path to the card image
 * @param {string} [format] File format
 * @returns {Promise<string>} Character data
 */
export const parse = async (cardUrl, format) => {
    const fileFormat = format === undefined ? 'png' : format;

    switch (fileFormat) {
        case 'png': {
            const fh = await fs.promises.open(cardUrl, 'r');
            try {
                const { size: fileSize } = await fh.stat();
                const headerBuf = Buffer.allocUnsafe(8);
                if (fileSize < 8 || await readExact(fh, headerBuf, 0, 8, 0) < 8) {
                    throw new Error('Invalid .png file header');
                }
                assertPngSignature(headerBuf);

                const prefixBuf = Buffer.allocUnsafe(6);
                let pos = 8;
                let isFirst = true;
                let ended = false;
                let textChunkCount = 0;
                /** @type {Buffer | null} */
                let ccv3Data = null;
                /** @type {Buffer | null} */
                let charaData = null;

                while (pos + 8 <= fileSize) {
                    if (await readExact(fh, headerBuf, 0, 8, pos) < 8) {
                        break;
                    }
                    const len = headerBuf.readUInt32BE(0);
                    const type = headerBuf.toString('ascii', 4, 8);

                    if (isFirst) {
                        if (type !== 'IHDR') {
                            throw new Error('IHDR header missing');
                        }
                        isFirst = false;
                    }

                    if (type === 'IEND') {
                        ended = true;
                        break;
                    }

                    const chunkEnd = pos + 12 + len;
                    if (chunkEnd > fileSize) {
                        break;
                    }

                    if (type === 'tEXt') {
                        textChunkCount++;
                        if (len >= 4) {
                            const prefixLen = Math.min(len, 6);
                            const readPrefix = await readExact(fh, prefixBuf, 0, prefixLen, pos + 8);
                            const slice = prefixBuf.subarray(0, readPrefix);
                            const nullIdx = slice.indexOf(0);
                            const hasNull = nullIdx !== -1;
                            const kwLen = hasNull ? nullIdx : (len <= 5 ? len : -1);

                            if (kwLen === 4 || kwLen === 5) {
                                const kw = slice.toString('latin1', 0, kwLen).toLowerCase();
                                if ((kw === 'ccv3' && ccv3Data === null) || (kw === 'chara' && charaData === null)) {
                                    const textOffset = hasNull ? kwLen + 1 : len;
                                    const textLen = len - textOffset;
                                    const textBuf = Buffer.allocUnsafe(textLen);
                                    if (textLen > 0) {
                                        const got = await readExact(fh, textBuf, 0, textLen, pos + 8 + textOffset);
                                        if (got < textLen) {
                                            break;
                                        }
                                        if (textBuf.indexOf(0) !== -1) {
                                            throw new Error('Invalid NULL character found. 0x00 character is not permitted in tEXt content');
                                        }
                                    }
                                    if (kw === 'ccv3') {
                                        ccv3Data = textBuf;
                                    } else {
                                        charaData = textBuf;
                                    }
                                }
                            }
                        }
                    }

                    pos = chunkEnd;
                }

                if (!ended) {
                    throw new Error('.png file ended prematurely: no IEND header was found');
                }

                if (textChunkCount === 0) {
                    console.error('PNG metadata does not contain any text chunks.');
                    throw new Error('No PNG metadata.');
                }

                if (ccv3Data !== null) {
                    return Buffer.from(ccv3Data.toString('latin1'), 'base64').toString('utf8');
                }

                if (charaData !== null) {
                    return Buffer.from(charaData.toString('latin1'), 'base64').toString('utf8');
                }

                console.error('PNG metadata does not contain any character data.');
                throw new Error('No PNG metadata.');
            } finally {
                await fh.close();
            }
        }
        case 'json': {
            return await fs.promises.readFile(cardUrl, 'utf8');
        }
    }

    throw new Error('Unsupported format');
};

