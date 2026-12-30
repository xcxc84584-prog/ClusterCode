import {validTelemetryRows} from '../../contracts/public/ui-telemetry.mjs';
export async function readTelemetry(request){
  const reader=request.body?.getReader();
  if(!reader)return null;
  const chunks=[];let size=0;
  try{while(true){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>16384){await reader.cancel();return null;}chunks.push(value);}}finally{reader.releaseLock();}
  const bytes=new Uint8Array(size);let pos=0;for(const chunk of chunks){bytes.set(chunk,pos);pos+=chunk.length;}
  try{
    const rows=JSON.parse(new TextDecoder().decode(bytes));
    if(!validTelemetryRows(rows))return null;
    return rows;
  }catch{return null;}
}
