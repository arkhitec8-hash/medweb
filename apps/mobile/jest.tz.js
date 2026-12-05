// Runs the whole suite with the "device" in Los Angeles while the demo patient lives in Sydney, so
// any logic that leaks the device time zone into the patient's schedule fails loudly.
module.exports = async () => {
  process.env.TZ = 'America/Los_Angeles';
};
