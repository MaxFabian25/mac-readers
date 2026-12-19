//! The Calendar reader: serves calendars and events from the accounts on this
//! Mac, through Apple's `EventKit`, on its own private socket.

pub mod eventkit;
pub mod model;
pub mod routes;
