import { expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync, rmSync, readFileSync, symlinkSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ConfigService } from '../config/config.service';
import { UploadsService } from '../uploads/uploads.service';
import { ReplyFiles } from './reply-files';
import { checkGlb } from '@shared/glb';
import { glb } from './glb.fixture';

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
