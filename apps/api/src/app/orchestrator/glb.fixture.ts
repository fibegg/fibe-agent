export function glb(extra = {}) {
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
