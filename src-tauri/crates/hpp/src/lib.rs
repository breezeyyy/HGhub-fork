//! HGhub Plugin Protocol host. No content providers or upstream-specific code.
mod content;
pub mod capabilities;
pub mod error;
mod forms;
pub mod ipc;
pub mod library;
pub mod manager;
pub mod media;
pub mod model;
mod native;
mod network;
pub mod proxy;
pub mod network_policy;
mod resolver_preferences;
mod runtime;
mod store;
pub mod web_login;
pub mod wire;

pub use error::{PluginError, Result};
pub use manager::PluginManager;

/// 清空共享 HTTP 连接池与固定 DNS 缓存（休眠唤醒 / 回前台 / 网络切换后调用）。
pub fn evict_connections() {
    network::pool::evict_connections();
}
