// Provider boundary: business code does not know R2 bindings or bucket names.
export function createR2BlockStore(bucket){
 if(!bucket)return null;
 return {
  async put(key,bytes){await bucket.put(key,bytes,{httpMetadata:{contentType:'application/octet-stream'}});},
  async get(key,expected){const object=await bucket.get(key);if(!object)return null;if(object.size!==expected){await object.body?.cancel();return null;}return new Uint8Array(await object.arrayBuffer());},
  async delete(key){await bucket.delete(key);}
 };
}
