//! Reads contact names through the Contacts framework. Apple declares these
//! calls without the promises Rust needs, so objc2 marks them `unsafe`.
//!
//! The file calls only the access request, the lookup by phone number or email
//! address, and the getters of the three name fields. The one setter it calls
//! tells its own request whom to look for.
//! `crates/service/tests/read_only.rs` lists every call it may make.
#![allow(unsafe_code)]

use std::cell::RefCell;
use std::ptr::NonNull;

use block2::RcBlock;
use mac_readers_service::http::Access;
use mac_readers_service::sandbox::{Frameworks, Inside};
use objc2::rc::{Retained, autoreleasepool};
use objc2::runtime::{Bool, ProtocolObject};
use objc2::{AnyThread, Message};
use objc2_contacts::{
    CNAuthorizationStatus, CNContact, CNContactEmailAddressesKey, CNContactFamilyNameKey,
    CNContactFetchRequest, CNContactGivenNameKey, CNContactOrganizationNameKey,
    CNContactPhoneNumbersKey, CNContactStore, CNEntityType, CNKeyDescriptor, CNPhoneNumber,
};
use objc2_foundation::{NSArray, NSError, NSPredicate, NSString};

use crate::routes::{Handle, NameSource, RawName, ReadFailed};

/// Contact names from the accounts on this Mac.
pub struct ContactsKitSource {
    /// Kept alive so that the pending access request has a store.
    request_store: Retained<CNContactStore>,
}

impl ContactsKitSource {
    #[must_use]
    pub fn new(_: &Inside<Frameworks>) -> Self {
        Self {
            request_store: new_store(),
        }
    }

    /// Asks macOS for Contacts access. The first call shows the Allow prompt;
    /// later ones answer from the stored choice.
    pub fn request_access(&self) {
        let completion = RcBlock::new(|granted: Bool, _: *mut NSError| {
            eprintln!("contacts: access granted: {}", granted.as_bool());
        });
        // SAFETY: Contacts copies the block before it returns, and calls it
        // once on a queue of its own; the block only prints a boolean.
        unsafe {
            self.request_store
                .requestAccessForEntityType_completionHandler(CNEntityType::Contacts, &completion);
        }
    }
}

fn new_store() -> Retained<CNContactStore> {
    // SAFETY: `new` runs CNContactStore's plain initialiser with no arguments.
    unsafe { CNContactStore::new() }
}

/// The only fields a fetch fills: given name, family name, organisation, and
/// the one that macOS compares with `handle`. Without that one macOS finds the
/// contact, fails to compare it and says that nobody matches.
#[must_use]
pub fn keys_for(handle: &Handle) -> Retained<NSArray<ProtocolObject<dyn CNKeyDescriptor>>> {
    // SAFETY: the key constants are immutable strings that the Contacts
    // framework exports and keeps alive.
    let keys = unsafe {
        [
            CNContactGivenNameKey,
            CNContactFamilyNameKey,
            CNContactOrganizationNameKey,
            match handle {
                Handle::Phone(_) => CNContactPhoneNumbersKey,
                Handle::Email(_) => CNContactEmailAddressesKey,
            },
        ]
    };
    NSArray::from_slice(&keys.map(ProtocolObject::from_ref))
}

fn predicate(handle: &Handle) -> Option<Retained<NSPredicate>> {
    // SAFETY: class methods that take a live NSString or CNPhoneNumber and
    // return a new object.
    unsafe {
        match handle {
            Handle::Phone(number) => {
                let number =
                    CNPhoneNumber::phoneNumberWithStringValue(&NSString::from_str(number))?;
                Some(CNContact::predicateForContactsMatchingPhoneNumber(&number))
            }
            Handle::Email(address) => Some(CNContact::predicateForContactsMatchingEmailAddress(
                &NSString::from_str(address),
            )),
        }
    }
}

/// What `status` lets the reader do.
#[must_use]
pub fn access_of(status: CNAuthorizationStatus) -> Access {
    match status {
        CNAuthorizationStatus::Authorized => Access::Granted,
        CNAuthorizationStatus::Limited => Access::Limited,
        CNAuthorizationStatus::NotDetermined => Access::NotDetermined,
        _ => Access::Denied,
    }
}

impl NameSource for ContactsKitSource {
    fn access(&self) -> Access {
        // SAFETY: a class method that takes a plain enum value.
        access_of(unsafe {
            CNContactStore::authorizationStatusForEntityType(CNEntityType::Contacts)
        })
    }

    fn matches(&self, handle: &Handle) -> Result<Vec<RawName>, ReadFailed> {
        autoreleasepool(|_| {
            let predicate = predicate(handle).ok_or(ReadFailed)?;
            let found = RefCell::new(Vec::new());
            let keep = RcBlock::new(|contact: NonNull<CNContact>, _: NonNull<Bool>| {
                // SAFETY: Contacts passes a live contact.
                found
                    .borrow_mut()
                    .push(unsafe { contact.as_ref() }.retain());
            });
            // macOS can find nobody and give an error at once. The call that
            // returns a list would hide that error here, so this one is used.
            let mut error = None;
            // SAFETY: the predicate comes from CNContact's predicate methods,
            // as the fetch requires, the keys are Contacts' own, and the block
            // runs only until the call returns.
            let worked = unsafe {
                let request = CNContactFetchRequest::initWithKeysToFetch(
                    CNContactFetchRequest::alloc(),
                    &keys_for(handle),
                );
                request.setPredicate(Some(&predicate));
                new_store().enumerateContactsWithFetchRequest_error_usingBlock(
                    &request,
                    Some(&mut error),
                    &keep,
                )
            };
            if !worked || error.is_some() {
                return Err(ReadFailed);
            }
            Ok(found
                .take()
                .iter()
                .map(|contact| {
                    // SAFETY: getters for three keys that the fetch filled, on
                    // a CNContact that the block kept.
                    unsafe {
                        RawName {
                            given: contact.givenName().to_string(),
                            family: contact.familyName().to_string(),
                            organization: contact.organizationName().to_string(),
                        }
                    }
                })
                .collect())
        })
    }
}
