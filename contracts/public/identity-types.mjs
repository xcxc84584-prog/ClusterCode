// Login kind (guest or registered) is independent of membership and blocking.
// IDs are labels, not permission rankings.
export const identityTypes=Object.freeze(['blacklist','member','user','visitor']);
export const identityType=row=>row.blocked?'blacklist':row.kind==='user'&&row.member_level!=null?'member':row.kind;
export const loginKind=type=>type==='member'?'user':type;
export const isRegistered=type=>type==='user'||type==='member';
export const validLevelId=id=>Number.isInteger(id)&&id>0&&id<=2147483647;
export const validLevelName=name=>typeof name==='string'&&/^[a-z][a-z0-9_-]{0,31}$/.test(name);
