"use strict";

const test = require("node:test");
const assert = require("node:assert");

process.env.KEYCLOAK_ENABLED = "false";
process.env.FEATURE_ID_PROPERTY_NAME = "ID";
process.env.FEATURE_NAME_PROPERTY_NAME = "NAME";
process.env.MAX_NUMBER_OF_TARGET_DATES_PER_PUT_REQUEST = "45";

const axios = require("axios");
const persistance = require("../service/KomMonitorIndicatorPersistanceService");

const baseUrl = "http://data-management.example/management";
const indicatorMetadata = {
  indicatorId: "indicator-1",
  indicatorName: "Indicator",
  applicableSpatialUnits: [],
  permissions: [],
  isPublic: true,
  ownerId: "owner-1"
};
const spatialUnitMetadata = {
  spatialUnitId: "unit-1",
  spatialUnitLevel: "Unit"
};

function indicatorGeoJson() {
  return {
    type: "FeatureCollection",
    features: [
      {
        type: "Feature",
        geometry: null,
        properties: { ID: "1", NAME: "One", "DATE_2024-01-01": 5 }
      }
    ]
  };
}

async function putWithStatus(status) {
  const originalPut = axios.put;
  const requests = [];
  axios.put = async function(url, body) {
    requests.push({ url: url, body: body });
    return { status: status, statusText: "", data: "" };
  };
  try {
    const result = await persistance.putIndicatorById(baseUrl, indicatorMetadata, ["2024-01-01"],
      spatialUnitMetadata, indicatorGeoJson());
    return { result: result, requests: requests };
  }
  finally {
    axios.put = originalPut;
  }
}

test("PUT indicator succeeds when data management answers 200", async () => {
  const outcome = await putWithStatus(200);
  assert.strictEqual(outcome.requests.length, 1);
  assert.strictEqual(outcome.requests[0].url, baseUrl + "/indicators/indicator-1");
  assert.strictEqual(outcome.result, baseUrl + "/indicators/indicator-1/unit-1");
});

test("PUT indicator succeeds when data management answers 201", async () => {
  const outcome = await putWithStatus(201);
  assert.strictEqual(outcome.requests.length, 1);
  assert.strictEqual(outcome.result, baseUrl + "/indicators/indicator-1/unit-1");
});
