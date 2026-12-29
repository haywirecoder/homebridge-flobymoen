"use strict";

class FloWaterSensor {
    constructor(flo, device, log, config, Service, Characteristic, UUIDGen) {
    this.Characteristic = Characteristic;
    this.Service = Service;
    this.serialNumber = device.serialNumber;
    this.model = device.deviceModel;
    this.clearOnNoLeak =  config.clearOnNoLeak ?? false;
    this.log = log;
    this.name = device.name;
    this.version = device.version;
    this.currentTemperature = device.temperature ?? -180;
    this.currentHumidity = device.humidity ?? 0.0;
    this.leakDected = false;
    this.isConnected = device.isConnected;
    this.batteryLevel = device.batterylevel ?? 0;
    this.IsTemperatureAndHumidity = config.showTemperatureAndHumidity ?? true;
    this.flo = flo;
    this.device = device;
    this.deviceid = device.deviceid.toString();
    this.uuid = UUIDGen.generate(this.deviceid);
    this.flo.on(this.deviceid, this.refreshState.bind(this));
    // Set tampered when device is offline
    this.systemTampered = Characteristic.StatusTampered.NOT_TAMPERED;
  }

  refreshState(eventData)
  {
    this.log.debug(`Device updated requested: ` , eventData);
    this.currentTemperature = eventData.device.temperature ?? -180;
    this.currentHumidity = eventData.device.humidity ?? 0.0;
    this.batteryLevel = eventData.device.batterylevel ?? 0;
    var leakdectedOnCritical = false;

    // Is device offline?
    if ((eventData.device.offline != 0 ) || (eventData.device.isConnected == false )) 
      this.systemTampered = this.Characteristic.StatusTampered.TAMPERED;
    else
      this.systemTampered = this.Characteristic.StatusTampered.NOT_TAMPERED;

    // Should leak clear once water is not longer detect ?
    if (this.clearOnNoLeak == false) 
      if(eventData.device.notifications.criticalCount > 0) leakdectedOnCritical = true;

    // get the leak sensor service to update status
    const leakService = this.accessory.getService(this.Service.LeakSensor);
    if((leakdectedOnCritical) || (eventData.device.waterdetect))
    { 
      this.leakDected = true; 
      leakService.updateCharacteristic(this.Characteristic.LeakDetected, this.Characteristic.LeakDetected.LEAK_DETECTED);
      leakService.updateCharacteristic(this.Characteristic.StatusTampered, this.systemTampered);
    }
     else  { 
      this.leakDected = false;
      leakService.updateCharacteristic(this.Characteristic.LeakDetected, this.Characteristic.LeakDetected.LEAK_NOT_DETECTED);
      leakService.updateCharacteristic(this.Characteristic.StatusTampered, this.systemTampered);
    }
  }

  setAccessory(accessory) {
    this.accessory = accessory;
    this.accessory.getService(this.Service.AccessoryInformation)
        .setCharacteristic(this.Characteristic.Manufacturer, 'Moen')
        .setCharacteristic(this.Characteristic.Model, 'Water Sensor ' + this.model)
        .setCharacteristic(this.Characteristic.SerialNumber, this.serialNumber)
        .setCharacteristic(this.Characteristic.FirmwareRevision, this.version);

    // Add leak sensor
    var leakService = this.accessory.getService(this.Service.LeakSensor);
    if(leakService == undefined) leakService = this.accessory.addService(this.Service.LeakSensor, this.name); 
    leakService.getCharacteristic(this.Characteristic.LeakDetected)
        .on('get', async callback => this.getLeakStatus(callback));
  
    if (this.isConnected == false)  
      leakService.setCharacteristic(this.Characteristic.StatusTampered, this.Characteristic.StatusTampered.TAMPERED);
    else
      leakService.setCharacteristic(this.Characteristic.StatusTampered, this.Characteristic.StatusTampered.NOT_TAMPERED);

    // Add battery service
    var batteryService = this.accessory.getService(this.Service.Battery);
    if(batteryService == undefined)  batteryService = this.accessory.addService(this.Service.Battery);
    batteryService.getCharacteristic(this.Characteristic.StatusLowBattery)
        .on('get', async callback => this.getStatusLowBattery(callback));
    batteryService.getCharacteristic(this.Characteristic.BatteryLevel)
        .on('get', async callback => this.getBatteryLevel(callback));

    // link battery service to leak sensor
    leakService.addLinkedService(batteryService);

    // Check if Temperature and Humidity should be shown in homekit
    var tempService;
    var humService;
    
    if (this.IsTemperatureAndHumidity)
    {
      // Add temperature sensor
      tempService = this.accessory.getService(this.Service.TemperatureSensor);
      if (tempService == undefined) tempService = this.accessory.addService(this.Service.TemperatureSensor);  
      // create handlers for required characteristics
      tempService.getCharacteristic(this.Characteristic.CurrentTemperature)
          .on('get', async callback => this.getCurrentTemperature(callback));

      // Add Humidity sensor
      humService = this.accessory.getService(this.Service.HumiditySensor);
      if (humService == undefined)  humService = this.accessory.addService(this.Service.HumiditySensor);  
      // create handlers for required characteristics
      humService.getCharacteristic(this.Characteristic.CurrentRelativeHumidity)
          .on('get', async callback => this.getCurrentRelativeHumidity(callback));
    }
    else {
      // Remove service if already created in cache accessory
      tempService = this.accessory.getService(this.Service.TemperatureSensor);
      if (tempService!= undefined) this.accessory.removeService(tempService);
      humService = this.accessory.getService(this.Service.HumiditySensor);
      if (humService != undefined) this.accessory.removeService(humService);  
    }

    // Report the state found at startup. Otherwise a sensor that is already wet shows no leak until it next checks in.
    this.refreshState({ device: this.device });
  }

  async getLeakStatus(callback) {
    if (this.leakDected)
    {
      return callback(null, this.Characteristic.LeakDetected.LEAK_DETECTED); 
    } else {
      return callback(null, this.Characteristic.LeakDetected.LEAK_NOT_DETECTED); 
    }
  }

  //Handle requests to get the current value of the "Current temperature" characteristic
  async getCurrentTemperature(callback) {
    // set this to a valid value for CurrentTemperature
    return callback(null,this.currentTemperature);
  }

  //Handle requests to get the current value of the "Current Relative Humidity" characteristic
  async getCurrentRelativeHumidity (callback) {
    return callback(null,this.currentHumidity);
  }
  
  // Battery status Low Battery status and Battery Level.
  async getStatusLowBattery(callback) {
    var currentValue = this.Characteristic.StatusLowBattery.BATTERY_LEVEL_NORMAL;
    if (this.batteryLevel < 20) currentValue = this.Characteristic.StatusLowBattery.BATTERY_LEVEL_LOW;
    return callback(null, currentValue);
  }

  async getBatteryLevel(callback) {
    return callback(null, this.batteryLevel);
  }

}

module.exports = FloWaterSensor;