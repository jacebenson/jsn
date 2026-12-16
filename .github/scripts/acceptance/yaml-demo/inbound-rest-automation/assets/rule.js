(function executeRule(current, previous) {
  current.description = 'Automated by inbound REST integration: ' + current.short_description;
})(current, previous);
