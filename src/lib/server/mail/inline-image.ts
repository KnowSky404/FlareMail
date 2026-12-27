import { crc32 } from 'node:zlib';
import { ApiError } from '$lib/server/http/api';

function unsupported(): never {
  throw new ApiError(415,'INLINE_IMAGE_UNSUPPORTED','图片格式或尺寸不受支持。');
}

function dimensions(width: number,height: number) {
  if (!width || !height || width>4096 || height>4096 || width*height>4194304) unsupported();
  return { width,height };
}

// Structural bounds for a single static raster, not a decoder. Reject trailing
// payloads, animation, compressed profiles and extended/multiple JPEG scans.
function png(b: Uint8Array,v: DataView) {
  if (b.length<45 || v.getUint32(0)!==0x89504e47 || v.getUint32(4)!==0x0d0a1a0a) unsupported();
  let offset=8, data=false;
  for (let i=0; i<512 && offset+12<=b.length; i++) {
    const length=v.getUint32(offset), end=offset+8+length;
    if (end+4>b.length || crc32(b.subarray(offset+4,end))!==v.getUint32(end)) unsupported();
    const tag=String.fromCharCode(...b.subarray(offset+4,offset+8));
    if (!i) {
      if (tag!=='IHDR' || length!==13 || b[24]!==8 || ![0,2,3,4,6].includes(b[25])
        || b[26] || b[27] || b[28]) unsupported();
    } else if (tag==='IEND') {
      if (!data || length || end+4!==b.length) unsupported();
      return dimensions(v.getUint32(16),v.getUint32(20));
    } else if (tag==='IDAT') {
      data ||= length>0;
    } else if (data || length>768 || !['PLTE','tRNS','gAMA','cHRM','sRGB','pHYs','bKGD','sBIT'].includes(tag)) unsupported();
    offset=end+4;
  }
  unsupported();
}

function jpeg(b: Uint8Array,v: DataView) {
  if (b.length<20 || v.getUint16(0)!==0xffd8) unsupported();
  let offset=2, frame, components=0, tables=false, huffman=false;
  for (let i=0; i<128 && offset+4<=b.length; i++) {
    if (b[offset++]!==255) unsupported();
    const marker=b[offset++], size=v.getUint16(offset), end=offset+size;
    if (size<2 || end>b.length) unsupported();
    if (marker===0xc0) {
      if (frame || size<11 || b[offset+2]!==8) unsupported();
      components=b[offset+7];
      if (![1,3].includes(components) || size!==8+3*components) unsupported();
      frame=dimensions(v.getUint16(offset+5),v.getUint16(offset+3));
    } else if (marker===0xda) {
      if (!frame || !tables || !huffman || size!==6+2*components || b[offset+2]!==components ||
        b[end-3]!==0 || b[end-2]!==63 || b[end-1]!==0 || end+2>=b.length) unsupported();
      for (let p=end;p<b.length;p++) {
        if (b[p]!==255) continue;
        const next=b[++p];
        if (next===0xd9 && p===b.length-1) return frame;
        if (next!==0 && !(next>=0xd0 && next<=0xd7)) unsupported();
      }
      unsupported();
    } else if (marker===0xdb && size>=67) tables=true;
    else if (marker===0xc4 && size>=20) huffman=true;
    else if (!(marker===0xe0 || (marker===0xdd && size===4))) unsupported();
    offset=end;
  }
  unsupported();
}

export function inlineDimensions(type: string,bytes: Uint8Array) {
  const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  if (type==='image/png') return png(bytes,view);
  if (type==='image/jpeg') return jpeg(bytes,view);
  unsupported();
}
