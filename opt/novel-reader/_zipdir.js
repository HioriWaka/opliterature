const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const srcDir = process.argv[2];
const outZip = process.argv[3];
if (!srcDir || !outZip) { console.error('usage: node zipdir.js <src> <out.zip>'); process.exit(1); }
if (!fs.existsSync(srcDir) || !fs.statSync(srcDir).isDirectory()) { console.error('src not dir:', srcDir); process.exit(1); }

function crc32(buf){let c,t=[];for(let n=0;n<256;n++){c=n;for(let k=0;k<8;k++)c=c&1?0xEDB88320^(c>>>1):c>>>1;t[n]=c>>>0;}let crc=0xFFFFFFFF;for(let i=0;i<buf.length;i++)crc=t[(crc^buf[i])&0xFF]^(crc>>>8);return (crc^0xFFFFFFFF)>>>0;}

const files=[];
(function walk(d,base){for(const e of fs.readdirSync(d,{withFileTypes:true})){const fp=path.join(d,e.name);const rel=base?base+'/'+e.name:e.name;if(e.isDirectory())walk(fp,rel);else if(e.isFile())files.push({rel,fp});}})(srcDir,'');

let locals=[],central=[],offset=0;
for(const f of files){
  const data=fs.readFileSync(f.fp);
  const comp=zlib.deflateRawSync(data);
  const crc=crc32(data);
  const name=Buffer.from(f.rel.split(path.sep).join('/'),'utf8');
  const lh=Buffer.alloc(30);
  lh.writeUInt32LE(0x04034b50,0);lh.writeUInt16LE(20,4);lh.writeUInt16LE(0,6);lh.writeUInt16LE(8,8);
  lh.writeUInt16LE(0,10);lh.writeUInt16LE(0,12);lh.writeUInt32LE(crc,14);
  lh.writeUInt32LE(comp.length,18);lh.writeUInt32LE(data.length,22);
  lh.writeUInt16LE(name.length,26);lh.writeUInt16LE(0,28);
  locals.push(lh,name,comp);
  const ch=Buffer.alloc(46);
  ch.writeUInt32LE(0x02014b50,0);ch.writeUInt16LE(20,4);ch.writeUInt16LE(20,6);ch.writeUInt16LE(0,8);
  ch.writeUInt16LE(8,10);ch.writeUInt16LE(0,12);ch.writeUInt16LE(0,14);ch.writeUInt32LE(crc,16);
  ch.writeUInt32LE(comp.length,20);ch.writeUInt32LE(data.length,24);ch.writeUInt16LE(name.length,28);
  ch.writeUInt16LE(0,30);ch.writeUInt16LE(0,32);ch.writeUInt16LE(0,34);ch.writeUInt16LE(0,36);
  ch.writeUInt32LE(0,38);ch.writeUInt32LE(offset,42);
  central.push(ch,name);
  offset+=lh.length+name.length+comp.length;
}
const cdStart=offset;let cdSize=0;for(const b of central)cdSize+=b.length;
const eocd=Buffer.alloc(22);
eocd.writeUInt32LE(0x06054b50,0);eocd.writeUInt16LE(files.length,8);eocd.writeUInt16LE(files.length,10);
eocd.writeUInt32LE(cdSize,12);eocd.writeUInt32LE(cdStart,16);
fs.writeFileSync(outZip,Buffer.concat([...locals,...central,eocd]));
console.log('ZIP='+outZip,'size='+fs.statSync(outZip).size,'files='+files.length);
