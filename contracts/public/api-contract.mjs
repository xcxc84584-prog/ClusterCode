// Plain, portable metadata only. A registered declaration is not an active service.
export function apiContract(id, description, request, response, example, options = {}) {
  return {id, module:id.split('.')[0], description, version:'1.0.0', transport:'local',
    defaultIdentity:'sapi', allowedIdentities:['sapi'], permissions:[id], dependencies:[],
    request, response, errors:['INVALID_REQUEST','PERMISSION_DENIED','SERVICE_UNAVAILABLE'],
    examples:[example], ...options};
}

// Co-located declaration helper for browser-instance APIs. Examples are data,
// not observations or successful remote calls.
export function localApi(id,method,description,request,response,exampleRequest,exampleResponse,options={}){
  return apiContract(id,description,request,response,{request:exampleRequest,response:exampleResponse},
    {runtime:'browser-instance',executionLocation:'browser-local',method,...options});
}
