use reqwest::{redirect::Policy, Url};
use serde_json::Value;
use std::time::Duration;

fn endpoint_for(base:&str, resource:&str)->Result<Url,String>{
  if base.len()>2048{return Err("模型服务地址过长".into());}
  let url=Url::parse(&format!("{}/{}",base.trim_end_matches('/'),resource)).map_err(|_|"无效的模型服务地址")?;
  let local=matches!(url.host_str(),Some("localhost"|"127.0.0.1"|"[::1]"));
  if !(url.scheme()=="https" || (url.scheme()=="http"&&local)) || !url.username().is_empty() || url.password().is_some() || url.query().is_some() || url.fragment().is_some(){return Err("仅允许 HTTPS 或本机 HTTP 地址，不可附加凭据或参数".into());}
  Ok(url)
}
fn endpoint(base:&str)->Result<Url,String>{endpoint_for(base,"chat/completions")}
fn model_endpoint(base:&str)->Result<Url,String>{endpoint_for(base,"models")}
fn vault(url:&Url)->Result<keyring::Entry,String>{
 keyring::Entry::new("FlowQuanta",url.as_str()).map_err(|_|"系统凭据存储不可用".into())
}
#[tauri::command]
pub async fn save_ai_key(base_url:String,key:String)->Result<(),String>{
 let entry=vault(&endpoint(&base_url)?)?;
 if key.trim().is_empty(){return Err("密钥不能为空".into());}
 entry.set_password(key.trim()).map_err(|_|"无法写入系统凭据存储".into())
}
#[tauri::command]
pub async fn ai_chat(base_url:String,body:Value)->Result<Value,String>{
 let url=endpoint(&base_url)?;
 if body.to_string().len()>262144{return Err("模型请求过大".into());}
 let key=vault(&url)?.get_password().map_err(|_|"请先为当前服务地址保存 API Key")?;
 let client=reqwest::Client::builder().timeout(Duration::from_secs(60)).redirect(Policy::none()).build().map_err(|_|"无法初始化模型客户端")?;
 let mut res=client.post(url).bearer_auth(key).json(&body).send().await.map_err(|_|"模型请求失败或超时")?;
 if !res.status().is_success(){return Err(format!("模型服务 HTTP {}",res.status().as_u16()));}
 let mut bytes=Vec::new();
 while let Some(chunk)=res.chunk().await.map_err(|_|"读取模型响应失败")?{
  if bytes.len()+chunk.len()>1048576{return Err("模型响应过大".into());} bytes.extend_from_slice(&chunk);
 }
  serde_json::from_slice(&bytes).map_err(|_|"模型未返回 JSON".into())
}

fn parse_model_ids(value:Value)->Vec<String>{
 let Some(data)=value.get("data").and_then(Value::as_array) else{return Vec::new()};
 let mut seen=std::collections::HashSet::new();
 data.iter().filter_map(|item|item.get("id").and_then(Value::as_str))
  .map(str::trim)
  .filter(|id|!id.is_empty()&&id.len()<=256&&!id.chars().any(char::is_control))
  .filter(|id|seen.insert((*id).to_owned()))
  .take(500)
  .map(str::to_owned)
  .collect()
}

#[tauri::command]
pub async fn ai_list_models(base_url:String)->Result<Vec<String>,String>{
 let url=model_endpoint(&base_url)?;
 let key_url=endpoint(&base_url)?;
 let key=vault(&key_url)?.get_password().map_err(|_|"请先为当前服务地址保存 API Key")?;
 let client=reqwest::Client::builder().timeout(Duration::from_secs(30)).redirect(Policy::none()).build().map_err(|_|"无法初始化模型客户端")?;
 let mut res=client.get(url).bearer_auth(key).send().await.map_err(|_|"模型列表请求失败或超时")?;
 if !res.status().is_success(){return Err(format!("模型服务 HTTP {}",res.status().as_u16()));}
 let mut bytes=Vec::new();
 while let Some(chunk)=res.chunk().await.map_err(|_|"读取模型列表失败")?{
  if bytes.len()+chunk.len()>1048576{return Err("模型列表响应过大".into());}
  bytes.extend_from_slice(&chunk);
 }
 let parsed:Value=serde_json::from_slice(&bytes).map_err(|_|"模型服务未返回有效 JSON")?;
 Ok(parse_model_ids(parsed))
}
