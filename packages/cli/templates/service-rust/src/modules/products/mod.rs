//! Products: `/products`. Reading needs `products:read`, writing `products:write`.

pub mod controller;
pub mod model;
pub mod repository;
pub mod request;
pub mod routes;
pub mod service;

pub use routes::routes;
