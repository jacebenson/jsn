(function runInboundAction(email, emailAction) {
  // Stored for the Reply inbound action only. This fixture does not run or
  // simulate mailbox delivery; when a real reply triggers the action, append
  // its subject as an incident work note.
  current.work_notes = 'Inbound email reply: ' + (email.subject || '');
  current.update();
})(email, emailAction);
