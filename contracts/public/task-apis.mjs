import {apiContract} from './api-contract.mjs';
export const cleanupTaskId='iam-expiry-cleanup';
const row={id:'string',state:'running|paused|completed',revision:'integer',checkpoint:{batches:'integer'},updatedAt:'ISO timestamp'};
const contract=(id,description,request,response,example,exampleResponse,dependencies=[])=>apiContract(id,description,request,response,{request:example,response:exampleResponse},{dependencies,errors:['INVALID_REQUEST','SERVICE_UNAVAILABLE','LEASE_LOST','BACKPRESSURE']});
export const taskContracts=[
  contract('database.task.claim','Acquire or recover a fenced cleanup lease.',{id:'task ID',lease:'opaque UUID',leaseSeconds:'integer'},'internal lease record or null',{id:cleanupTaskId,lease:'<uuid>',leaseSeconds:120},null),
  contract('database.task.save','Commit a checkpoint only for the current unexpired lease.',{id:'task ID',lease:'opaque UUID',revision:'integer',state:'running|paused|completed',checkpoint:'{batches:integer}',leaseSeconds:'integer'},'internal lease record or null',{id:cleanupTaskId,lease:'<uuid>',revision:1,state:'paused',checkpoint:{batches:1},leaseSeconds:120},null),
  contract('database.task.status','Read persisted task checkpoint.',{id:'task ID'},row,{id:cleanupTaskId},{id:cleanupTaskId,state:'paused',revision:2,checkpoint:{batches:1},updatedAt:'<timestamp>'}),
  contract('task.cleanup.run','Run bounded, idempotent IAM expiry cleanup and checkpoint each successful batch.',{}, {status:'busy|paused|completed',checkpoint:'{batches:integer}'},{},{status:'paused',checkpoint:{batches:8}},['database.task.claim','database.task.save','database.iam.cleanup']),
  contract('task.storage.run','Claim and execute lease-protected durable storage jobs.',{maxJobs:'integer?'},{processed:'integer',results:'job result[]'},{maxJobs:4},{processed:0,results:[]},['storage.job.claim','storage.job.save','storage.job.delete.objects']),
  contract('task.status','Read the actual durable cloud task state.',{id:'task ID'},row,{id:cleanupTaskId},{id:cleanupTaskId,state:'paused',revision:2,checkpoint:{batches:1},updatedAt:'<timestamp>'},['database.task.status'])
];
export const taskCommands=[{path:'diagnosis task status',operation:'status',description:'Inspect a persisted cloud task (iam-expiry-cleanup).',params:[{name:'Id',type:'string',required:true}]}];
