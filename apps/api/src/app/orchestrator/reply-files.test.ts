import { expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync, rmSync, readFileSync, symlinkSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ConfigService } from '../config/config.service';
import { UploadsService } from '../uploads/uploads.service';
import { ReplyFiles } from './reply-files';
import { checkGlb } from '@shared/glb';

function glb(extra = {}) {
  const json = Buffer.from(JSON.stringify({ asset:{version:'2.0'}, buffers:[{byteLength:36}], nodes:[{mesh:0}],
    scenes:[{nodes:[0]}], meshes:[{primitives:[{attributes:{POSITION:0}}]}], bufferViews:[{buffer:0,byteLength:36}],
    accessors:[{componentType:5126,count:3,type:'VEC3',bufferView:0,min:[0,0,0],max:[1,1,0]}], ...extra }));
  const n = Math.ceil(json.length/4)*4;
  const bytes = Buffer.alloc(28+n+36);
  bytes.set(new Uint8Array(new Uint32Array([0x46546c67,2,bytes.length,n,0x4e4f534a]).buffer));
  bytes.fill(32,20,20+n); bytes.set(json,20);
  bytes.writeUInt32LE(36,20+n); bytes.writeUInt32LE(0x004e4942,24+n);
  bytes.set(new Uint8Array(new Float32Array([0,0,0,1,0,0,0,1,0]).buffer),28+n);
  return bytes;
}

test('rejects external assets, cyclic nodes, corrupt files and excessive geometry', () => {
  for (const data of [glb({images:[{uri:'https://example.com/image.jpg'}]}), glb({nodes:[{children:[0]}]}),
    glb({accessors:[{count:8000000}]}), glb().subarray(0,40)]) expect(()=>checkGlb(data)).toThrow();
});

test('each reply gets a private copy and closed turns reject further attachments', async () => {
  const dir=mkdtempSync(join(tmpdir(),'attach-'));
  const root=join(dir,'work');
  mkdirSync(root);
  try {
    const uploads=new UploadsService({getConversationDataDir:()=>dir} as ConfigService);
    const turn=()=>new ReplyFiles(uploads,'default',()=>root,()=>true);
    const first=turn(), second=turn(), source=join(root,'horse.glb');
    writeFileSync(source,glb());
    await first.attach('horse.glb','Horse');
    first.close();
    expect(first.files[0]).toMatchObject({mediaType:'model/gltf-binary',originalFilename:'horse.glb',caption:'Horse'});
    const saved=uploads.getPath(first.files[0].storedFilename);
    if (!saved) throw Error('missing saved attachment');
    writeFileSync(source,glb({extras:{version:2}}));
    await second.attach('horse.glb');
    expect(first.files[0].storedFilename).not.toBe(second.files[0].storedFilename);
    expect(readFileSync(saved)).toEqual(glb());
    await expect(first.attach('horse.glb')).rejects.toThrow();
    symlinkSync(saved,join(root,'escape.glb'));
    for (const file of ['escape.glb','../horse.glb','https://invalid/horse.glb','app.js']) {
      await expect(second.attach(file)).rejects.toThrow();
    }
    await second.discard();
    expect(uploads.getPath(second.files[0].storedFilename)).toBeNull();
    expect(existsSync(saved)).toBe(true);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
