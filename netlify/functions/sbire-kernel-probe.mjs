import { createHash, timingSafeEqual } from "node:crypto";
const expected = Buffer.from("50000a1acca6a09d942ccdfcd399ce104a831b42c59b3d8c9537421081abca1f", "hex");
const expires = Date.parse("2026-12-26T14:35:00Z");
const reader = "\nconst initial=page.url();\nif(initial===\"about:blank\"||!initial||initial.startsWith(\"chrome:\")){\n try{await page.goto(\"https://my.trulyinbox.com/\",{waitUntil:\"commit\",timeout:6500});}catch{return {state:\"site_navigation_timeout\"};}\n}\nif(new URL(page.url()).origin!==\"https://my.trulyinbox.com\")return {state:\"site_login_or_redirect\"};\nconst poll=async (fn,tries=10)=>{for(let i=0;i<tries;i++){let x=await fn();if(x)return x;await page.waitForTimeout(500)}return null};\nconst nav=await poll(async()=>{for(const r of [\"link\",\"button\"]){const x=page.getByRole(r,{name:/^(email accounts|mailboxes)$/i}).first();if(await x.isVisible())return x;}return null;},8);\nif(nav)try{await nav.click({timeout:2500,noWaitAfter:true});}catch{}\nif(new URL(page.url()).origin!==\"https://my.trulyinbox.com\")return {state:\"site_login_or_redirect\"};\nconst findRow=async()=>page.evaluate(({email})=>{\n const canon=e=>{let [l,d]=e.toLowerCase().split(\"@\");return d===\"gmail.com\"?l.replaceAll(\".\",\"\")+\"@\"+d:e.toLowerCase()};\n const visible=e=>e.getClientRects().length>0;\n const candidates=[...document.querySelectorAll(\"tr,[role=row]\")].filter(visible).filter(r=>(r.innerText.match(/[a-z0-9._%+-]+@[a-z0-9.-]+\\.[a-z]{2,}/ig)||[]).some(e=>canon(e)===canon(email)));\n if(candidates.length!==1)return null;\n const row=candidates[0], parent=row.closest(\"table,[role=table],[role=grid]\");\n const headers=parent?[...parent.querySelectorAll(\"th,[role=columnheader]\")].map(x=>x.innerText.trim()):[];\n const cells=[...row.querySelectorAll(\"td,[role=cell],[role=gridcell]\")].map(x=>x.innerText.trim());\n const measures={};\n headers.forEach((h,i)=>{if(/^(?:warmup )?(?:spam(?: rate| detected| %)?|sent|delivered|bounced|deliverability)$/i.test(h)&&/^[\\d., ]+%?$/.test(cells[i]||\"\"))measures[h]=cells[i]});\n const href=[...row.querySelectorAll(\"a[href]\")].map(a=>new URL(a.getAttribute(\"href\"),location.origin)).find(x=>x.origin===location.origin&&/^\\/email-accounts\\/[0-9]+(?:\\/|$)/.test(x.pathname))?.pathname;\n return {href,measures};\n},{email});\nconst row=await poll(findRow,9);\nif(!row){\n const status=await page.evaluate(()=>({signIn:!!document.querySelector('input[type=password]')||/\\/(login|sign-in|signin|auth)(\\/|$)/i.test(location.pathname),challenge:/verify you are human|checking your browser|attention required/i.test((document.body?.innerText||\"\").slice(0,800)),tables:!!document.querySelector(\"table,[role=table]\")}));\n return {state:status.challenge?\"site_challenge\":status.signIn?\"site_login_required\":status.tables?\"mailbox_not_identified\":\"dashboard_not_found\"};\n}\nif(!row.href){\n const knownEmail=page.getByText(email,{exact:true});\n if(await knownEmail.count()===1 && await knownEmail.isVisible()){\n  const canNavigate=await knownEmail.evaluate(e=>{\n   const t=e.closest(\"tr,[role=row]\");if(!t)return false;\n   for(let p=e;p&&p!==t.parentElement;p=p.parentElement){\n     if(p instanceof HTMLAnchorElement&&p.origin===location.origin&&/^\\/email-accounts\\/[0-9]+/.test(p.pathname))return true;\n     if(p.getAttribute(\"role\")===\"link\" || (p.tagName!==\"BUTTON\"&&getComputedStyle(p).cursor===\"pointer\"))return true;\n   }\n   return false;\n  });\n  if(canNavigate){try{await knownEmail.click({timeout:2200,noWaitAfter:true});await page.waitForTimeout(600);}catch{}}\n }\n if(new URL(page.url()).origin===\"https://my.trulyinbox.com\"&&/^\\/email-accounts\\/[0-9]+(?:\\/|$)/.test(new URL(page.url()).pathname))row.href=new URL(page.url()).pathname;\n\n}\nif(row.href&&/^\\/email-accounts\\/[0-9]+(?:[/?#]|$)/.test(row.href)){\n try{if(new URL(page.url()).pathname!==row.href)await page.goto(new URL(row.href,\"https://my.trulyinbox.com\").href,{waitUntil:\"commit\",timeout:6000});}catch{return {state:\"mailbox_verified\",detail:false,measures:row.measures,summary:[]};}\n if(new URL(page.url()).origin!==\"https://my.trulyinbox.com\")return {state:\"site_login_or_redirect\"};\n const summary=await poll(async()=>page.evaluate(()=>{\n   const t=document.body?.innerText||\"\";\n   const lines=t.split(/\\n/).map(x=>x.trim()).filter(Boolean);\n   const nums=/^(?:\\d{1,8}(?:[.,]\\d{1,3})?\\s*%?|\\d{1,3}(?:[,\\s]\\d{3})+\\s*%)$/;\n   const data=[];\n   for(let i=0;i<lines.length;i++){\n    const l=lines[i];if(!/^(?:spam rate|spam detected|landed in spam|spam|inbox|delivered|bounced|sent|emails sent|deliverability(?: rate| score)?|(?:last|past) (?:7|30) days)$/i.test(l))continue;\n    const after=nums.test(lines[i+1]||\"\")?lines[i+1]:null;\n    const before=nums.test(lines[i-1]||\"\")?lines[i-1]:null;\n    data.push({label:l,after,before});\n   }\n   return data.some(x=>/spam/i.test(x.label))?data.slice(0,26):null;\n }),8);\n return {state:\"mailbox_verified\",detail:true,measures:row.measures,summary:summary??[]};\n}\nreturn {state:\"mailbox_verified\",detail:false,measures:row.measures,summary:[]};\n";
function reply(status,data) { return Response.json(data, {status,headers:{"cache-control":"no-store","x-content-type-options":"nosniff"}}); }
export default async function(request, context) {
 if(context?.deploy?.context!=="deploy-preview"||Date.now()>=expires)return reply(404,{state:"not_found"});
 if(request.method!=="POST")return reply(405,{state:"method_not_allowed"});
 const auth=request.headers.get("authorization")??"";
 if(!/^Bearer [a-f0-9]{64}$/.test(auth)||!timingSafeEqual(expected,createHash("sha256").update(auth.slice(7)).digest()))return reply(401,{state:"probe_unauthorized"});
 const key=Netlify.env.get("KERNEL_API_KEY")?.trim();
 if(!key)return reply(503,{state:"kernel_key_unavailable_in_preview"});
 let args;
 try{const raw=await request.text();if(raw.length>1024)return reply(400,{state:"invalid_input"});args=JSON.parse(raw);}catch{return reply(400,{state:"invalid_input"});}
 const email=typeof args?.email==="string"?args.email.toLowerCase():"";
 if(!/^[a-z0-9._-]{1,64}@[a-z0-9.-]{3,100}$/.test(email))return reply(400,{state:"invalid_input"});
 const [local,domain]=email.split("@"),local2=domain==="gmail.com"?local.replaceAll(".",""):local;
 const look=new Set([email,local2+"@"+domain,local,local2,email.replace("@","_at_"),(local2+"@"+domain).replace("@","_at_")]);
 const api=(path,method="GET",body=null,ms=8000)=>fetch("https://api.onkernel.com"+path,{method,signal:AbortSignal.timeout(ms),redirect:"error",headers:{authorization:"Bearer "+key,accept:"application/json",...(body?{"content-type":"application/json"}:{})},...(body?{body:JSON.stringify(body)}:{})});
 let sid="", result={state:"kernel_unreachable"}, closed=true;
 try{
  const p=await api("/profiles?limit=100");
  if(!p.ok)return reply(502,{state:"kernel_profiles_http_"+p.status});
  const payload=await p.json(), items=Array.isArray(payload)?payload:payload.profiles??payload.items??payload.data;
  if(!Array.isArray(items))return reply(502,{state:"kernel_profile_response_unrecognized",fields:Object.keys(payload).filter(x=>/^[a-z_]+$/i.test(x)).slice(0,10)});
  const matches=items.filter(x=>typeof x.name==="string"&&look.has(x.name.toLowerCase()));
  if(matches.length!==1)return reply(200,{state:matches.length?"kernel_profile_ambiguous":"kernel_profile_not_found",profileCount:items.length});
  const id=matches[0].id;
  if(typeof id!=="string"||!id)return reply(502,{state:"kernel_profile_id_missing"});
  if(args.read!==true)return reply(200,{state:"kernel_profile_match"});
  const b=await api("/browsers","POST",{headless:true,start_url:"https://my.trulyinbox.com/",profile:{id,save_changes:false},start_replay:false,challenge_handling:{enabled:false},timeout_seconds:90},14000);
  if(!b.ok)return reply(502,{state:"kernel_browser_http_"+b.status,code:(await b.json().catch(()=>({})))?.code??null});
  sid=(await b.json())?.session_id;
  if(typeof sid!=="string"||!sid)return reply(502,{state:"kernel_browser_id_missing"});
  const x=await api("/browsers/"+encodeURIComponent(sid)+"/playwright/execute","POST",{code:"const email="+JSON.stringify(email)+";\n"+reader,timeout_sec:31},34000);
  if(!x.ok)result={state:"kernel_playwright_http_"+x.status};
  else{
   const body=await x.json();
   if(body.success===false) result={state:"kernel_playwright_error",kind:String(body.error??"").match(/Timeout|net::ERR_[A-Z_]+|SyntaxError/)?.[0]??null};
   else{
    const v=typeof body.result==="string"?JSON.parse(body.result):body.result;
    result=v&&typeof v.state==="string"?v:{state:"kernel_playwright_result_missing"};
   }
  }
 }catch(e){result={state:e?.name==="TimeoutError"?"kernel_timeout":"kernel_execution_unavailable"};}
 finally{if(sid){try{const d=await api("/browsers/"+encodeURIComponent(sid),"DELETE",null,5000);closed=d.ok||d.status===404;}catch{closed=false;}}}
 return reply(200,{...result,closed});
}
