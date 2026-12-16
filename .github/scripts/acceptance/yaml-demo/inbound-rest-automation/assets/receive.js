(function process(request, response) {
  var payload = {};
  if (request.body && request.body.data) payload = request.body.data;
  else if (request.body && request.body.dataString) {
    try { payload = JSON.parse(request.body.dataString); } catch (e) { payload = {}; }
  }
  var gr = new GlideRecord('incident');
  gr.initialize();
  gr.short_description = payload.short_description || 'Inbound REST acceptance';
  gr.description = payload.description || '';
  var sysId = gr.insert();
  response.setStatus(201);
  response.setBody({
    result: {
      sys_id: sysId,
      number: gr.getValue('number'),
      short_description: gr.getValue('short_description')
    }
  });
})(request, response);
