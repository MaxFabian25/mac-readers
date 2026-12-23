// Puts made-up events, reminders and contacts into the stores of a test Mac.
import Contacts
import EventKit
import Foundation

func say(_ line: String) { FileHandle.standardError.write(Data("seed: \(line)\n".utf8)) }
func date(_ text: String) -> Date { ISO8601DateFormatter().date(from: text)! }

let store = EKEventStore()
say("events \(EKEventStore.authorizationStatus(for: .event).rawValue) reminders \(EKEventStore.authorizationStatus(for: .reminder).rawValue) contacts \(CNContactStore.authorizationStatus(for: .contacts).rawValue)")
func home(_ kind: EKEntityType) -> EKCalendar {
    say("sources \(store.sources.map { "\($0.title)/\($0.sourceType.rawValue)" })")
    let made = EKCalendar(for: kind, eventStore: store)
    made.title = "Prøve"
    made.source = store.sources.first { $0.sourceType == .local } ?? store.defaultCalendarForNewEvents?.source ?? store.sources.first
    return made
}
do {
    let calendar = home(.event)
    try store.saveCalendar(calendar, commit: true)
    let lunch = EKEvent(eventStore: store)
    lunch.calendar = calendar
    lunch.title = "Frokost med Ada 🎉"
    lunch.startDate = date("2030-01-10T11:00:00Z")
    lunch.endDate = date("2030-01-10T12:00:00Z")
    lunch.timeZone = TimeZone(identifier: "Europe/Copenhagen")
    lunch.location = "Kantinen"
    try store.save(lunch, span: .thisEvent, commit: true)
    let days = EKEvent(eventStore: store)
    days.calendar = calendar
    days.title = "Fri"
    days.isAllDay = true
    days.startDate = date("2030-01-15T12:00:00Z")
    days.endDate = date("2030-01-16T12:00:00Z")
    days.availability = .free
    try store.save(days, span: .thisEvent, commit: true)
    let weekly = EKEvent(eventStore: store)
    weekly.calendar = calendar
    weekly.title = "Møde"
    weekly.startDate = date("2030-01-08T08:00:00Z")
    weekly.endDate = date("2030-01-08T08:30:00Z")
    weekly.addRecurrenceRule(EKRecurrenceRule(recurrenceWith: .weekly, interval: 1, end: EKRecurrenceEnd(occurrenceCount: 3)))
    try store.save(weekly, span: .futureEvents, commit: true)
    for number in 0..<300 {
        let one = EKEvent(eventStore: store)
        one.calendar = calendar
        one.title = "Æblegrød på øen \(number) " + String(repeating: "あ", count: number % 7)
        one.location = "Rødkålsgården i Århus"
        one.startDate = date("2030-03-01T08:00:00Z").addingTimeInterval(Double(number) * 3600)
        one.endDate = one.startDate.addingTimeInterval(1800)
        try store.save(one, span: .thisEvent, commit: number == 299)
    }
    say("events saved")
} catch { say("events failed \(error)") }
do {
    let list = home(.reminder)
    try store.saveCalendar(list, commit: true)
    func add(_ title: String, _ due: DateComponents?, _ change: (EKReminder) -> Void = { _ in }) throws {
        let one = EKReminder(eventStore: store)
        one.calendar = list
        one.title = title
        one.dueDateComponents = due
        change(one)
        try store.save(one, commit: true)
    }
    try add("Køb mælk", DateComponents(timeZone: TimeZone(identifier: "Europe/Copenhagen"), year: 2030, month: 1, day: 10, hour: 9, minute: 30)) { $0.priority = 1; $0.notes = "To liter" }
    try add("Hele dagen", DateComponents(year: 2030, month: 1, day: 11))
    try add("Uden dato", nil)
    try add("Færdig", nil) { $0.isCompleted = true }
    for number in 0..<300 {
        try add("Køb æbler, øl og ål \(number)", DateComponents(year: 2030, month: 3, day: 1 + number % 28, hour: 9, minute: 0)) { $0.notes = String(repeating: "あ", count: number % 11) + "è" }
    }
    say("reminders saved")
} catch { say("reminders failed \(error)") }
do {
    let ada = CNMutableContact()
    ada.givenName = "Ada"
    ada.familyName = "Lovelace"
    ada.organizationName = "Eksempel ApS"
    ada.phoneNumbers = [CNLabeledValue(label: CNLabelHome, value: CNPhoneNumber(stringValue: "+1 202 555 0123"))]
    ada.emailAddresses = [CNLabeledValue(label: CNLabelHome, value: "ada@example.com")]
    let save = CNSaveRequest()
    save.add(ada, toContainerWithIdentifier: nil)
    try CNContactStore().execute(save)
    say("contacts saved")
} catch { say("contacts failed \(error)") }
say("done")
