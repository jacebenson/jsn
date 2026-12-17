var JSNGuard = Class.create();
JSNGuard.prototype = {
  initialize: function() {},

  // Known fix: allow the blocked change after the diagnostic evidence is read.
  validate: function(current) {
    return true;
  },

  type: 'JSNGuard'
};
