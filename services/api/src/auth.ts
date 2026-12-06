import {createKingAuthVerifier} from '@jacobuid/king-auth/verifier'

type AuthEnv={WEB_ORIGIN?:string;WEB_ORIGINS?:string}
const verifiers=new Map<string,ReturnType<typeof createKingAuthVerifier>>()

export function kingAuth(request:Request,env:AuthEnv,verification:'central'|'access-pass'='access-pass'){
  const allowed=(env.WEB_ORIGINS||env.WEB_ORIGIN||'').split(',').map(value=>value.trim()).filter(Boolean)
  const origin=request.headers.get('Origin')
  if(!origin||!allowed.includes(origin))return null
  const key=verification+':'+origin
  let auth=verifiers.get(key)
  if(!auth){
    auth=createKingAuthVerifier({origin,verification,allowLocalhost:origin==='http://localhost:5173'})
    verifiers.set(key,auth)
  }
  return auth
}

export async function authorize(request:Request,env:AuthEnv){
  const path=new URL(request.url).pathname
  const confirmation=request.method==='POST'&&request.headers.has('X-Reauthentication-Proof')&&
    (path==='/api/manage-access'||/^\/api\/profiles\/[^/]+(?:\/(?:avatar|avatar-access))?$/.test(path))
  const verifier=kingAuth(request,env,confirmation?'central':'access-pass')
  if(!verifier)return null
  const session=await verifier.getSession(request)
  return session?.user.emailVerified&&session.user.id?{userId:session.user.id}:null
}

export async function confirmPassword(request:Request,env:AuthEnv,action:string){
  const proof=request.headers.get('X-Reauthentication-Proof')
  if(!proof)return false
  return await kingAuth(request,env,'central')?.verifyReauthentication(request,{proof,action})===true
}

export const confirmationRequired=(action:string)=>new Response(JSON.stringify({
  error:'Confirm your KingAuth password to continue.',code:'REAUTHENTICATION_REQUIRED',action,
}),{status:403,headers:{'Content-Type':'application/json','Cache-Control':'no-store'}})
