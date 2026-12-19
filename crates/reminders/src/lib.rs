//! The Reminders reader: serves the open reminders from the accounts on this
//! Mac, through Apple's `EventKit`, on its own private socket.

pub mod completion;
pub mod eventkit;
pub mod model;
pub mod routes;
