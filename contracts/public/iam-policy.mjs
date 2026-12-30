// One definition used by parameter catalogue, IAM CLI and runtime defaults.
export const iamPolicyFields=Object.freeze([
  ['visitorDays','visitordays',7,1,30,'Visitor expiry in days'],
  ['visitorTouchMin','visitortouchmin',10,1,60,'Minimum visitor touch interval (minutes)'],
  ['sessionMinutes','sessionminutes',1440,5,43200,'User session lifetime (minutes)'],
  ['oauthSeconds','oauthseconds',300,60,600,'OAuth state lifetime (seconds)'],
  ['timeoutMs','timeoutms',15000,1000,60000,'Provider request deadline (milliseconds)']
].map(([key,arg,value,min,max,description])=>Object.freeze({key,arg,value,min,max,description})));
export const runtimePolicyDefaults=Object.freeze({
  iamConcurrency:64,netConcurrency:32,databaseConcurrency:128,networkResponseBytes:262144,
  jwksCacheMs:300000,identityQueryTimeoutMs:15000,cleanupBatch:1000,cleanupRounds:8,uiProgressDelayMs:500,agentTokenDefaultSeconds:3600,agentTokenMaxSeconds:86400,agentTokenMaxActive:32,adminSessionSeconds:3600,adminSessionMaxActive:16,mcpConcurrency:32,identityNodeMaxActive:128,identityReplicaHealthMs:60000,identityReplicaMaxLagMs:2000,auditCompletionTimeoutMs:2000,diagnosisConcurrency:16,diagnosisTimeoutMs:30000,diagnosisAdminConcurrency:4,controlPlanSeconds:300,providerHealthMaxAgeMs:60000,providerProbeTimeoutMs:5000,policyCacheMs:5000
});
export const runtimePolicyFields=Object.freeze([
  ['iamConcurrency',1,8192,'IAM admission per edge instance'],
  ['netConcurrency',1,8192,'NET admission per edge instance'],
  ['databaseConcurrency',1,8192,'Database admission per edge instance'],
  ['networkResponseBytes',16384,1048576,'NET provider JSON response limit'],
  ['jwksCacheMs',1000,3600000,'Google JWKS cache lifetime'],
  ['identityQueryTimeoutMs',1000,60000,'Identity SQL request deadline'],
  ['cleanupBatch',1,10000,'Expiry rows per category per batch'],
  ['cleanupRounds',1,32,'Maximum cleanup batches per invocation'],
  ['agentTokenDefaultSeconds',60,86400,'Default delegated token lifetime'],
  ['agentTokenMaxSeconds',60,86400,'Delegation maximum lifetime'],
  ['agentTokenMaxActive',1,128,'Maximum active delegations per owner'],
  ['adminSessionSeconds',60,86400,'Administrator session lifetime'],
  ['adminSessionMaxActive',1,128,'Maximum live sessions per password generation'],
  ['mcpConcurrency',1,8192,'MCP protocol admission independent of NET calls'],
  ['identityNodeMaxActive',1,8192,'Identity operations admitted per database node and runtime'],
  ['identityReplicaHealthMs',1000,3600000,'Maximum identity replica observation age'],
  ['identityReplicaMaxLagMs',0,60000,'Maximum lag for explicitly eventual identity log queries'],
  ['auditCompletionTimeoutMs',1000,15000,'Bounded audit completion grace after a command'],
  ['diagnosisConcurrency',1,256,'Diagnosis per-instance command admission'],
  ['diagnosisTimeoutMs',1000,60000,'Diagnosis request deadline'],
  ['diagnosisAdminConcurrency',1,64,'Reserved administrator recovery admission'],
  ['controlPlanSeconds',60,1800,'Reset preview validity'],
  ['providerHealthMaxAgeMs',1000,3600000,'Maximum age of observed provider health'],
  ['providerProbeTimeoutMs',1000,60000,'Read-only provider probe deadline'],
  ['policyCacheMs',1000,30000,'Completed policy cache lifetime'],
  ['uiProgressDelayMs',100,750,'UI progress display threshold']
].map(([key,min,max,description])=>Object.freeze({key,value:runtimePolicyDefaults[key],min,max,description})));
