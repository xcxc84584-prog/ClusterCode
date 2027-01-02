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
  jwksCacheMs:300000,identityQueryTimeoutMs:15000,cleanupBatch:1000,cleanupRounds:8,uiProgressDelayMs:500,agentTokenDefaultSeconds:3600,agentTokenMaxSeconds:86400,agentTokenMaxActive:32,adminSessionSeconds:3600,adminSessionMaxActive:16,mcpConcurrency:32,identityNodeMaxActive:128,identityReplicaHealthMs:60000,identityReplicaMaxLagMs:2000,auditCompletionTimeoutMs:2000,diagnosisConcurrency:16,diagnosisTimeoutMs:30000,diagnosisAdminConcurrency:4,controlPlanSeconds:300,providerHealthMaxAgeMs:60000,providerProbeTimeoutMs:5000,policyCacheMs:5000,observationSamplePermille:100,observationRetentionDays:7,observationWriteTimeoutMs:2000,observationWriteConcurrency:4,identityBreakerFailures:3,identityBreakerCooldownMs:30000,cleanupLeaseSeconds:120,supplierMaxActive:16,supplierBreakerFailures:3,supplierBreakerCooldownMs:15000,localFlushMs:100,localSnapshotEvery:32,localStorageWarningPercent:80,localRoomCacheLimit:4,
  localBackupConcurrency:2,localConfigPollMs:15000,chatWindowSize:50,localRecoveryEvidenceRetentionDays:30,offlineUnlockMaxHours:72
});
export const runtimePolicyFields=Object.freeze([
  ['iamConcurrency',1,8192,'IAM admission per edge instance','iam',false],
  ['netConcurrency',1,8192,'NET admission per edge instance','net',false],
  ['databaseConcurrency',1,8192,'Database admission per edge instance','database',false],
  ['networkResponseBytes',16384,1048576,'NET provider JSON response limit','net',false],
  ['jwksCacheMs',1000,3600000,'Google JWKS cache lifetime','iam',false],
  ['identityQueryTimeoutMs',1000,60000,'Identity SQL request deadline','database',false],
  ['cleanupBatch',1,10000,'Expiry rows per category per batch','task',false],
  ['cleanupRounds',1,32,'Maximum cleanup batches per invocation','task',false],
  ['agentTokenDefaultSeconds',60,86400,'Default delegated token lifetime','iam',false],
  ['agentTokenMaxSeconds',60,86400,'Delegation maximum lifetime','iam',false],
  ['agentTokenMaxActive',1,128,'Maximum active delegations per owner','iam',false],
  ['adminSessionSeconds',60,86400,'Administrator session lifetime','iam',false],
  ['adminSessionMaxActive',1,128,'Maximum live sessions per password generation','iam',false],
  ['mcpConcurrency',1,8192,'MCP protocol admission independent of NET calls','mcp',false],
  ['identityNodeMaxActive',1,8192,'Identity operations admitted per database node and runtime','database',false],
  ['identityReplicaHealthMs',1000,3600000,'Maximum identity replica observation age','database',false],
  ['identityReplicaMaxLagMs',0,60000,'Maximum lag for explicitly eventual identity log queries','database',false],
  ['auditCompletionTimeoutMs',1000,15000,'Bounded audit completion grace after a command','diagnosis',false],
  ['diagnosisConcurrency',1,256,'Diagnosis per-instance command admission','diagnosis',false],
  ['diagnosisTimeoutMs',1000,60000,'Diagnosis request deadline','diagnosis',false],
  ['diagnosisAdminConcurrency',1,64,'Reserved administrator recovery admission','diagnosis',false],
  ['controlPlanSeconds',60,1800,'Reset preview validity','system',false],
  ['providerHealthMaxAgeMs',1000,3600000,'Maximum age of observed provider health','net',false],
  ['providerProbeTimeoutMs',1000,60000,'Read-only provider probe deadline','net',false],
  ['observationSamplePermille',0,1000,'Successful provider request sample per thousand; failures retained','net',false],
  ['observationRetentionDays',1,31,'Operational event retention in days (not IAM audit)','database',false],
  ['observationWriteTimeoutMs',100,10000,'Best-effort observation SQL deadline','database',false],
  ['observationWriteConcurrency',1,64,'Concurrent provider observation writes per instance','database',false],
  ['identityBreakerFailures',1,20,'DB02 consecutive infrastructure failures before opening circuit','database',false],
  ['identityBreakerCooldownMs',1000,300000,'DB02 circuit cooldown before a single recovery probe','database',false],
  ['cleanupLeaseSeconds',30,600,'Fenced cleanup lease lifetime','task',false],
  ['supplierMaxActive',1,256,'Per OAuth supplier concurrent operation limit','net',false],
  ['supplierBreakerFailures',1,20,'Consecutive OAuth infrastructure failures before opening circuit','net',false],
  ['supplierBreakerCooldownMs',1000,300000,'OAuth circuit recovery cooldown','net',false],
  ['policyCacheMs',1000,30000,'Completed policy cache lifetime','system',false],
  ['localFlushMs',0,1000,'Local persistence batch delay','storage',true],
  ['localSnapshotEvery',2,512,'Local full snapshot commit interval','storage',true],
  ['localStorageWarningPercent',50,95,'Browser storage warning threshold','storage',true],
  ['localRoomCacheLimit',1,32,'Target retained chat rooms; active and busy rooms may exceed target','storage',true],
  ['localBackupConcurrency',1,8,'Bounded parallel block operations during local Fold backup','storage',true],
  ['localRecoveryEvidenceRetentionDays',1,365,'Local corrupt-block recovery evidence retention in days','storage',true],
  ['localConfigPollMs',5000,300000,'Public runtime policy polling interval (milliseconds)','ui',true],
  ['chatWindowSize',10,200,'Initial persisted messages loaded per chat room window','ui',true],
  ['offlineUnlockMaxHours',1,720,'Maximum lifetime of signed offline local-data unlock snapshot (hours)','iam',true],
  ['uiProgressDelayMs',100,750,'UI progress display threshold','ui',true]
].map(([key,min,max,description,owner,isPublic])=>Object.freeze({key,value:runtimePolicyDefaults[key],min,max,description,owner,public:isPublic})));
export const publicRuntimePolicyFields=Object.freeze(runtimePolicyFields.filter(f=>f.public));
export const storageProtocolConstants=Object.freeze({
  TEXT_BLOCK_BYTES:512_000,
  MAX_BLOCK_BYTES:1_000_000,
  WINDOW_BYTES:128_000,
  MAX_WINDOW_BYTES:512_000,
  DELTA_THRESHOLDS:Object.freeze({pending:1_000_000,snapshot:256_000_000,diff:128_000_000,full:512_000_000}),
  ZIP_MAX_FILES:10_000,
  ZIP_MAX_BYTES:100*1024*1024
});
