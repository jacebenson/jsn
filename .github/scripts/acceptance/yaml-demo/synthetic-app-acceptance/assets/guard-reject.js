var JSNGuard = Class.create();
JSNGuard.prototype = {
  initialize: function() {},

  // Deliberately rejects the blocked change so the diagnostic scenario has a
  // deterministic failure to inspect and fix.
  validate: function(current) {
    if (String(current.state) === 'blocked') {
      throw new Error('JSN synthetic guard rejected state=blocked');
    }
  },

  type: 'JSNGuard'
};
