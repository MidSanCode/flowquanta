mod ai;
mod verify;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
	tauri::Builder::default()
		.plugin(tauri_plugin_dialog::init())
		.plugin(tauri_plugin_fs::init())
		.invoke_handler(tauri::generate_handler![select_project_directory,skills_directory,ai::save_ai_key,ai::ai_chat,ai::ai_list_models,verify::verify_ai_helper])
		.run(tauri::generate_context!())
		.expect("error while running FlowQuanta");
}

#[tauri::command]
fn skills_directory<R:tauri::Runtime>(app:tauri::AppHandle<R>)->Result<String,String>{
 use tauri::Manager;
 use tauri_plugin_fs::FsExt;
 let path=app.path().app_data_dir().map_err(|e|e.to_string())?.join("skills");
 std::fs::create_dir_all(&path).map_err(|e|e.to_string())?;
 app.fs_scope().allow_directory(&path,true).map_err(|e|e.to_string())?;
 Ok(path.to_string_lossy().into_owned())
}

#[tauri::command]
fn select_project_directory<R: tauri::Runtime>(app: tauri::AppHandle<R>, title: String) -> Result<Option<String>, String> {
	use tauri_plugin_dialog::DialogExt;
	use tauri_plugin_fs::FsExt;
	let Some(selected) = app.dialog().file().set_title(title).blocking_pick_folder() else { return Ok(None) };
	let path = selected.into_path().map_err(|error| error.to_string())?;
	if !path.is_dir() { return Err("所选路径不是文件夹。".to_string()); }
	app.fs_scope().allow_directory(&path, true).map_err(|error| error.to_string())?;
	Ok(Some(path.to_string_lossy().into_owned()))
}
