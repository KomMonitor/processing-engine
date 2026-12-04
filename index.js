'use strict';

require('dotenv').config();

if(process.env.DISABLE_LOGS === 'true'){
  console.log = function(){};
}

/*
* initialise keycloak dependant URLs to management endpoints
*/
process.env.KOMMONITOR_DATA_MANAGEMENT_URL_CRUD = process.env.KOMMONITOR_DATA_MANAGEMENT_URL;
process.env.KOMMONITOR_DATA_MANAGEMENT_URL_GET = process.env.KOMMONITOR_DATA_MANAGEMENT_URL;
// Computation always uses the verified execution principal at the ordinary DM
// endpoint. A legacy switch must not substitute a public or technical reader.

var path = require('path');
var http = require('http');
var oas3Tools = require('oas3-tools');

var express = require('express');
var cors = require('cors');
var serveStatic = require('serve-static');

var bodyParser = require('body-parser');

var serverPort = process.env.PORT || 8086;

var keycloakHelperService = require("kommonitor-keycloak-helper");
keycloakHelperService.initKeycloakHelper(process.env.KEYCLOAK_AUTH_SERVER_URL, process.env.KEYCLOAK_REALM, process.env.KEYCLOAK_RESOURCE, process.env.KEYCLOAK_CLIENT_SECRET, process.env.KEYCLOAK_ADMIN_RIGHTS_USER_NAME, process.env.KEYCLOAK_ADMIN_RIGHTS_USER_PASSWORD, process.env.KOMMONITOR_ADMIN_ROLENAME);


// swaggerRouter configuration
var options = {
  routing: {
      controllers: path.join(__dirname, './controllers')
  },
};

var expressAppConfig = oas3Tools.expressAppConfig(path.join(__dirname, 'api/openapi.yaml'), options);

var openApiApp = expressAppConfig.getApp();


const app = express();

app.use(bodyParser.json({limit:'50mb'}));
app.use(bodyParser.urlencoded({extended:true, limit:'50mb'}));

const corsOptions = {
  // exposedHeaders: 'Access-Control-Allow-Origin,Location,Connection,Content-Type,Date,Transfer-Encoding'
  exposedHeaders: ['Access-Control-Allow-Origin','Location','Connection','Content-Type','Date','Transfer-Encoding','Origin','X-Requested-With', 'Accept'],
  origin: "*"
};

// Every computation entry and output uses active introspection, even when an old
// deployment disables the generic helper's POST-only switch. Documentation stays public.
const authenticate = require('./service/ExecutionContextService').middleware;
app.use(['/script-engine', '/processing/script-engine'], (req, res, next) => {
  if (req.method === 'OPTIONS') return next();
  return authenticate(req, res, next);
});
app.use(['/tmp', '/processing/tmp'], (req, res) => res.status(404).end());

// app.use(cors());
app.use(serveStatic(path.join(__dirname, "docs")));

// Add headers
app.use(/.*/, cors(corsOptions));

for (let i = 2; i < openApiApp._router.stack.length; i++) {
    app._router.stack.push(openApiApp._router.stack[i])
}



// Initialize the Swagger middleware
if (require.main === module) http.createServer(app).listen(serverPort, function () {
    console.log('Your server is listening on port %d (http://localhost:%d)', serverPort, serverPort);
    console.log('Swagger-ui is available on http://localhost:%d/docs', serverPort);
});
module.exports = app;
