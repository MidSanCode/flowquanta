use serde_json::Value;
use std::{io::{Read,Write},process::{Command,Stdio},thread,time::{Duration,Instant}};

// Only fixed commands enter the shell. Source and test inputs travel on stdin;
// expected values never enter the container and are compared in the parent.
fn harness(language:&str,symbol:&str,code:&str,inputs:&Value)->Result<(&'static str,&'static str,String),String>{
 if symbol.len()!=15 || !symbol.starts_with("fq_") || !symbol[3..].bytes().all(|b|b.is_ascii_hexdigit()){return Err("无效的函数标识".into());}
 let encoded=base64(inputs.to_string().as_bytes());
 Ok(match language{
 "python"=>("python:3.12-slim","cat > helper.py && python -I -m py_compile helper.py && python -I helper.py",format!("{code}\nimport base64,json\nprint(json.dumps([{symbol}(v) for v in json.loads(base64.b64decode(\"{encoded}\"))],allow_nan=False))\n")),
 "typescript"=>("flowquanta-ts:5","cat > helper.ts && tsc --strict --target es2022 --skipLibCheck helper.ts && node helper.js",format!("{code}\nconsole.log(JSON.stringify(JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(\"{encoded}\"),c=>c.charCodeAt(0)))).map((v: Record<string,unknown>)=>{symbol}(v))));\n")),
 "go"=>("golang:1.23","cat > helper.go && GOCACHE=/tmp/cache GOMAXPROCS=1 CGO_ENABLED=0 go run helper.go",format!("package main\nimport (\"encoding/base64\";\"encoding/json\";\"fmt\")\n{code}\nfunc main(){{raw,err:=base64.StdEncoding.DecodeString(\"{encoded}\");if err!=nil{{panic(err)}};var data []map[string]any;if json.Unmarshal(raw,&data)!=nil{{panic(\"input\")}};out:=[]any{{}};for _,v:=range data{{out=append(out,{symbol}(v))}};b,err:=json.Marshal(out);if err!=nil{{panic(err)}};fmt.Println(string(b))}}")),
 _=>return Err("不支持的语言".into())})
}
fn base64(data:&[u8])->String{
 const TABLE:&[u8;64]=b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
 let mut out=String::new();
 for chunk in data.chunks(3){
  let a=chunk[0] as u32;let b=chunk.get(1).copied().unwrap_or(0) as u32;let c=chunk.get(2).copied().unwrap_or(0) as u32;
  let bits=(a<<16)|(b<<8)|c;let mut vals=[0usize;4];for (i,x) in vals.iter_mut().enumerate(){*x=((bits>>(18-i*6))&63)as usize;}
  out.push(TABLE[vals[0]] as char);out.push(TABLE[vals[1]] as char);out.push(if chunk.len()>1{TABLE[vals[2]] as char}else{'='});out.push(if chunk.len()>2{TABLE[vals[3]] as char}else{'='});
 }
 out
}
fn same_json(a:&Value,b:&Value)->bool{
 match(a,b){
  (Value::Number(x),Value::Number(y))=>match(x.as_f64(),y.as_f64()){(Some(a),Some(b))=>a==b,_=>false},
  (Value::Array(x),Value::Array(y))=>x.len()==y.len()&&x.iter().zip(y).all(|(a,b)|same_json(a,b)),
  (Value::Object(x),Value::Object(y))=>x.len()==y.len()&&x.iter().all(|(k,v)|y.get(k).is_some_and(|w|same_json(v,w))),
  _=>a==b,
 }
}
fn check(language:String,symbol:String,code:String,cases:Value)->Result<Vec<String>,String>{
 let rows=cases.as_array().filter(|a|!a.is_empty()&&a.len()<=80).ok_or("缺少验证用例")?;
 if code.len()>128000||cases.to_string().len()>262144||rows.iter().any(|r|!r["inputs"].is_object()||r.get("expected").is_none()){return Err("用例格式或大小错误".into());}
 let inputs=Value::Array(rows.iter().map(|r|r["inputs"].clone()).collect());
 let (image,command,source)=harness(&language,&symbol,&code,&inputs)?;
 let mut docker=Command::new("docker");
 #[cfg(windows)] {use std::os::windows::process::CommandExt; docker.creation_flags(0x08000000);}
  let mut child=docker.args(["run","--rm","--pull=never","-i","--network=none","--read-only","--cap-drop=ALL","--security-opt=no-new-privileges","--pids-limit=64","--memory=512m","--cpus=1","--user=65534:65534","--tmpfs=/tmp:rw,exec,nosuid,nodev,size=256m,uid=65534,gid=65534","-w","/tmp","--entrypoint=timeout",image,"45","sh","-c",command]).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().map_err(|_|"Docker 未安装，未执行验证")?;
 let mut input=child.stdin.take().unwrap();let out=child.stdout.take().unwrap();let err=child.stderr.take().unwrap();
 thread::spawn(move||{let _=input.write_all(source.as_bytes());});
 let stdout=thread::spawn(move||{let mut b=Vec::new();let _=out.take(262144).read_to_end(&mut b);b});
 let stderr=thread::spawn(move||{let mut b=Vec::new();let _=err.take(8192).read_to_end(&mut b);b});
 let start=Instant::now();
 let status=loop{
  if let Some(status)=child.try_wait().map_err(|_|"验证进程异常")?{break status;}
  if start.elapsed()>Duration::from_secs(55){let _=child.kill();let _=child.wait();return Err("隔离验证超时".into());}
  thread::sleep(Duration::from_millis(80));
 };
 if matches!(status.code(),None|Some(124..=127|137)){return Err(format!("隔离验证不可用或超时，请检查 Docker 和本地镜像 {image}"));}
 let output=stdout.join().map_err(|_|"无法读取验证结果")?;
  if !status.success(){
   let stderr=stderr.join().unwrap_or_default();
   let message=String::from_utf8_lossy(&stderr);
   if status.code()==Some(125)||["daemon","engine did not start","wsl","no such image","pull access denied","cannot connect"].iter().any(|marker|message.to_ascii_lowercase().contains(marker)){
    return Err(format!("Docker 隔离验证不可用：{}",message.chars().take(400).collect::<String>()));
   }
   let reason=if language=="typescript"&&!output.is_empty(){output}else{stderr};
  return Ok(vec![format!("编译或运行失败：{}",String::from_utf8_lossy(&reason).chars().take(400).collect::<String>())]);
 }
 let Ok(Value::Array(actual))=serde_json::from_slice(&output) else{return Ok(vec!["输出不是有效 JSON 数组".into()]);};
 if actual.len()!=rows.len(){return Ok(vec!["结果数量不匹配".into()]);}
  Ok(rows.iter().zip(actual).enumerate().filter_map(|(i,(r,v))|(!same_json(&r["expected"],&v)).then(||format!("用例 {} 输出错误：期望 {}，实际 {}",i+1,r["expected"],v))).collect())
}
#[tauri::command]
pub async fn verify_ai_helper(language:String,symbol:String,code:String,cases:Value)->Result<Vec<String>,String>{
 tauri::async_runtime::spawn_blocking(move||check(language,symbol,code,cases)).await.map_err(|_|"无法启动隔离验证")?
}
