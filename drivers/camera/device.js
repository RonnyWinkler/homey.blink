'use strict';

const Homey = require('homey');
const Duplex = require('stream').Duplex;

const LIVEVIEW_SNAPSHOT_COOLDOWN_MS = 2500;
const SNAPSHOT_CACHE_MS = 3000;
const BUSY_RETRY_DELAY_MS = 1500;
const BUSY_MAX_RETRIES = 2;

class cameraDevice extends Homey.Device {

    async onInit() {
        this.log('Blink camera init: '+this.getName()+' ID: '+this.getData().id);
        this.parent = this.getParent();
        this.snapshotImage = null;
        this.liveVideo = null;

        await this.updateCapabilities();

        // Register Capability listener
        this.registerCapabilityListener("onoff", async (value) => {
            await this.onCapabilityOnoff(value);
        });
        this.registerCapabilityListener("button_light_on", async (value) => {
            await this.onCapabilityLight(true);
        });
        this.registerCapabilityListener("button_light_off", async (value) => {
            await this.onCapabilityLight(false);
        });
       
        // Init video timestamp, use current time to get alerts for motions in the future, not in the past
        let now = new Date()
        now = Date.parse(now);
        this.setCapabilityValue("video_timestamp", now);

        // Register Flow-Trigger
        this._flowTriggerSnapshotCreated = this.homey.flow.getDeviceTriggerCard("snapshot_created");
        // this._flowTriggerSnapshotCreated.registerRunListener(async (args, state) => {
        //     return ( !args.id || args.id === state.id);
        // });
        
        // Register images
        setTimeout( async () => {
            this.registerImage().catch(error => this.error(error));
            this.registerVideo().catch(error => this.error(error));
        },
            2 * 1000 // Wait 2 sec to device update until all child devices are initialized
        );

    } // end onInit

    async updateCapabilities(){
        // add new capabilities
        if (!this.hasCapability('alarm_camera_offline')){
            await this.addCapability('alarm_camera_offline');
        }

    }

    getParent(){
        this.parent = this.homey.app.getAccountDevice(this.getData().accountId); 
        if (this.parent){
            const settingsData = {
                    account_device : this.parent.getName() || '',
                    account_id : this.parent.getData().id.toString() || '',
                    camera_id : this.getData().id.toString() || ''
                };

            this.setSettings( settingsData ).catch(error => {this.error("getParent().setSettings(): ", error.message, settingsData)});
            this.setDeviceAvailable();
        }
        else{
            this.setDeviceUnavailable();
        }
        return this.parent;
    }

    // Capability-/Flow-/Event handling =========================================================================
    async onCapabilityOnoff(state) {
        //if value = true, it's on.. else off'
        if (state) {
            this.log('Camera '+this.getData().id+' motion alarm enabled.');
            this.enableCameraMotion();
            this.setCapabilityValue("onoff", true);
        } else {
            this.log('Camera '+this.getData().id+' motion alarm disabled.');
            this.disableCameraMotion();
            this.setCapabilityValue("onoff", false);
        }
    }

    async onCapabilityLight(on){
        this.log('Camera '+this.getData().id+' light on: ', on);
        await this.setCameraLight(on);
    }

    async registerImage() {
        this.log('registerImage() '+this.getName()+' ID: '+this.getData().id);
        this.snapshotImage = await this.homey.images.createImage();
        this.setCameraImage('snapshot', this.homey.__('devices.camera.snapshot'), this.snapshotImage);
        this.snapshotImage.setStream(async stream => {
            try{
                let res = await this.getNewCameraSnapshot();
                if (!res) {
                    throw new Error("Invalid Image");
                }
                this.log("Image stream received => pipe to device image");
                return await res.pipe(stream);
                // res.body.pipe(stream);
            }
            catch(error){
                this.error("registerImage() Error calling getNewCameraSnapshot(): "+error);
                this.log("Close the stream to prevent the app waiting for timeout.");
                stream.end();
                throw new Error(this.homey.__('devices.camera.snapshot_error'));
            }
        });
    }

    /**
     * Registers a Live View RTSP video stream on the device using Homey ManagerVideos.
     *
     * Uses runtime feature detection to keep compatibility with older Homey firmware (`>=8.1.0`)
     * that does not expose `homey.videos`. Uses a dedicated `'liveview'` ID separate from
     * `'snapshot'` so snapshot capture and live streaming never collide with Blink HTTP 409 errors.
     *
     * @public
     * @returns {Promise<void>}
     * @example
     * await this.registerVideo();
     */
    async registerVideo() {
        if (!this.homey.videos || typeof this.homey.videos.createVideoRTSP !== 'function' || typeof this.setCameraVideo !== 'function') {
            this.log('Homey Videos API not available on this firmware version');
            return;
        }

        this.log('registerVideo() ' + this.getName() + ' ID: ' + this.getData().id);
        const video = await this.homey.videos.createVideoRTSP();

        video.registerVideoUrlListener(async () => {
            try {
                if (!this.getParent()) {
                    throw new Error(this.homey.__('devices.camera.liveview_error'));
                }
                const cameraId = this.getData().id;
                if (this._snapshotInFlight) {
                    await this._snapshotInFlight.catch(() => {});
                }

                const bridge = (this.homey.app && typeof this.homey.app.getRtspBridge === 'function')
                    ? this.homey.app.getRtspBridge()
                    : null;
                await this._stopLiveViewAndCooldown(cameraId, bridge, 'live view restart');

                let liveview = null;
                for (let attempt = 0; attempt <= BUSY_MAX_RETRIES; attempt += 1) {
                    try {
                        liveview = await this.parent.startCameraLiveView(cameraId);
                        break;
                    } catch (err) {
                        if (this._isConflictError(err) && attempt < BUSY_MAX_RETRIES) {
                            this.log(`registerVideo() Camera ${cameraId} busy (409), retry ${attempt + 1}/${BUSY_MAX_RETRIES}`);
                            await this._sleep(BUSY_RETRY_DELAY_MS);
                            continue;
                        }
                        throw err;
                    }
                }

                if (!liveview || !liveview.server) {
                    throw new Error(this.homey.__('devices.camera.liveview_error'));
                }

                // Legacy Gen 1 Blink cameras may return standard RTSP/RTSPS URLs directly.
                if (liveview.server.startsWith('rtsps://') || liveview.server.startsWith('rtsp://')) {
                    return { url: liveview.server };
                }

                if (liveview.server.startsWith('immis://')) {
                    const activeBridge = bridge || this.homey.app.getRtspBridge();
                    const rtspUrl = await activeBridge.createSession(cameraId, liveview, async () => {
                        if (this.getParent()) {
                            await this.parent.stopCameraLiveView(liveview.networkId, liveview.commandId);
                        }
                    });
                    return { url: rtspUrl };
                }

                throw new Error('Unsupported Blink liveview protocol');
            } catch (error) {
                this.error('registerVideo() Error starting live view:', error.message);
                throw new Error(this.homey.__('devices.camera.liveview_error'));
            }
        });

        await this.setCameraVideo('liveview', this.homey.__('devices.camera.liveview'), video);
        this.liveVideo = video;
    }

    /**
     * Stops any active live stream session and unregisters image/video resources safely.
     *
     * @private
     * @returns {Promise<void>}
     * @example
     * await this._cleanupMedia();
     */
    async _cleanupMedia() {
        if (this.homey.app && typeof this.homey.app.getRtspBridge === 'function') {
            const bridge = this.homey.app.getRtspBridge();
            if (bridge) {
                bridge.stopCameraSessions(this.getData().id);
            }
        }
        if (this.liveVideo) {
            const video = this.liveVideo;
            this.liveVideo = null;
            await video.unregister().catch(error => this.error('Error unregistering liveVideo:', error));
        }
        if (this.snapshotImage) {
            const image = this.snapshotImage;
            this.snapshotImage = null;
            await image.unregister().catch(error => this.error('Error unregistering snapshotImage:', error));
        }
        this._lastSnapshotBuffer = null;
        this._lastSnapshotAt = 0;
    }

    /**
     * Waits for the given duration in milliseconds.
     *
     * @private
     * @param {number} ms - Mandatory sleep duration in milliseconds.
     * @returns {Promise<void>}
     * @example
     * await this._sleep(1500);
     */
    _sleep(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }

    /**
     * Determines whether an error represents a Blink HTTP 409 Conflict (camera busy).
     *
     * @private
     * @param {Error|string} error - Mandatory error object or message to inspect.
     * @returns {boolean} True if the error indicates HTTP 409 Conflict.
     * @example
     * if (this._isConflictError(err)) { ... }
     */
    _isConflictError(error) {
        if (!error) {
            return false;
        }
        if (error.code === 409) {
            return true;
        }
        return String(error.message || error).includes('status code: 409');
    }

    /**
     * Stops any active Live View session for a camera and waits for the remaining release cooldown.
     *
     * Calling this before starting a new snapshot or live view prevents Blink's relay from
     * aborting the new session with `0x08` or returning HTTP `409 Conflict`.
     *
     * @private
     * @param {string|number} cameraId - Mandatory Blink camera identifier.
     * @param {object|null} bridge - Optional RTSP bridge server instance.
     * @param {string} reason - Mandatory context label used in diagnostic logs.
     * @returns {Promise<void>}
     * @example
     * await this._stopLiveViewAndCooldown(cameraId, bridge, 'snapshot');
     */
    async _stopLiveViewAndCooldown(cameraId, bridge, reason) {
        if (!bridge) {
            return;
        }
        if (bridge.isCameraStreaming(cameraId)) {
            this.log(`Stopping active Live View before ${reason} for camera ${cameraId}`);
            bridge.stopCameraSessions(cameraId);
        }
        const elapsed = bridge.getTimeSinceLastStop(cameraId);
        if (elapsed < LIVEVIEW_SNAPSHOT_COOLDOWN_MS) {
            const waitMs = LIVEVIEW_SNAPSHOT_COOLDOWN_MS - elapsed;
            this.log(`Waiting ${waitMs}ms after Live View stop before ${reason} for camera ${cameraId}`);
            await this._sleep(waitMs);
        }
    }

    /**
     * Fetches a snapshot JPEG buffer while coordinating with active Live View sessions,
     * coalescing concurrent requests, caching briefly, and retrying on HTTP 409.
     *
     * @private
     * @returns {Promise<Buffer>} Raw JPEG snapshot buffer.
     * @example
     * const jpegBuffer = await this._fetchSnapshotBuffer();
     */
    async _fetchSnapshotBuffer() {
        if (this._lastSnapshotBuffer && this._lastSnapshotAt && (Date.now() - this._lastSnapshotAt) < SNAPSHOT_CACHE_MS) {
            this.log('Returning cached snapshot buffer for camera ' + this.getData().id);
            return this._lastSnapshotBuffer;
        }

        if (this._snapshotInFlight) {
            this.log('Coalescing concurrent snapshot request for camera ' + this.getData().id);
            return await this._snapshotInFlight;
        }

        this._snapshotInFlight = (async () => {
            const cameraId = this.getData().id;
            const bridge = (this.homey.app && typeof this.homey.app.getRtspBridge === 'function')
                ? this.homey.app.getRtspBridge()
                : null;

            await this._stopLiveViewAndCooldown(cameraId, bridge, 'snapshot');

            for (let attempt = 0; attempt <= BUSY_MAX_RETRIES; attempt += 1) {
                try {
                    const stream = await this.parent.getNewCameraSnapshot(cameraId);
                    const buffer = await this.stream2buffer(stream);
                    this._lastSnapshotBuffer = buffer;
                    this._lastSnapshotAt = Date.now();
                    return buffer;
                } catch (error) {
                    if (this._isConflictError(error) && attempt < BUSY_MAX_RETRIES) {
                        this.log(`Snapshot camera ${cameraId} busy (409), retry ${attempt + 1}/${BUSY_MAX_RETRIES}`);
                        await this._sleep(BUSY_RETRY_DELAY_MS);
                        continue;
                    }
                    throw error;
                }
            }
        })().finally(() => {
            this._snapshotInFlight = null;
        });

        return await this._snapshotInFlight;
    }

    
    // async createSnapshot(args){
    //     // Trigger "snapshot_created" flow using the image. This will trigger the image recording.
    //     this.log("createSnapshot(): Trigger Flow: snapshot_created. "+this.getName()+' ID: '+this.getData().id);
    //     //await this.snapshotImage.update();
    //     // Trigger flow
    //     let tokens = {
    //         device_name: this.getName(),
    //         image: this.snapshotImage
    //     };
    //     let state = {};
    //     this._flowTriggerSnapshotCreated.trigger(this, tokens, state)
    //         .catch(this.error);
    // }

    async createSnapshot(args){
        // Trigger "snapshot_created" flow using the image. This will trigger the image recording.
        this.log("createSnapshot(): Trigger Flow: snapshot_created. "+this.getName()+' ID: '+this.getData().id);
        // await this.snapshotImage.update();
        try{
            let localImage = await this.homey.images.createImage();
            let sourceStream = await this.snapshotImage.getStream();
            let snapshotBuffer = await this.stream2buffer(sourceStream);
            await localImage.setStream(async stream => {
                if (snapshotBuffer){
                    let sourceStream = this.buffer2stream(snapshotBuffer);
                    return await sourceStream.pipe(stream);
                }
            });

            // Trigger flow
            let tokens = {
                device_name: this.getName(),
                image: localImage
            };
            let state = {};
            this._flowTriggerSnapshotCreated.trigger(this, tokens, state)
                .catch(error => {
                    this.error("createSnapshot() => _flowTriggerSnapshotCreated.trigger(): ", error.message);
                });
            return tokens;
        }
        catch(error){
            this.error(error.message);
            throw new Error(error.message);
        }
    }

    stream2buffer(stream) {
        return new Promise((resolve, reject) => {
            const _buf = [];
            stream.on("data", (chunk) => _buf.push(chunk));
            stream.on("end", () => resolve(Buffer.concat(_buf)));
            stream.on("error", (err) => reject(err));
        });
    } 

    buffer2stream(buffer) {  
        let stream = new (require('stream').Duplex)();
        stream.push(buffer);
        stream.push(null);
        return stream;
    }

    async createVideo(args){
        // Request recording of a camera video
        this.log("createVideo(): Request recording of a camera video. "+this.getName()+' ID: '+this.getData().id);
        try{
            // Request video
            await this.requestCameraVideo();
        }
        catch(error){
            this.error("createVideo(): Error on video request: "+error.message);
            throw error;
        }
    }


    // Device methods =========================================================================
    setDeviceUnavailable(reason){
        this.setUnavailable(reason);
    }

    setDeviceAvailable(){
        this.setAvailable();
    }

    async updateDevice(cameraData){
        // Check parent to set device available
        this.getParent();
        // current Homescreen data from Account device
        if (cameraData){
            // enable/disable flood light control 
            if (cameraData.storm != undefined){
                if(!this.hasCapability('button_light_on')){
                    this.addCapability('button_light_on');
                }
                if(!this.hasCapability('button_light_off')){
                    this.addCapability('button_light_off');
                }
                await this.setSettings({floodlight_id: cameraData.storm.id.toString()});
                await this.setStoreValue('floodlight_id', cameraData.storm.id );
            }
            else{
                if(this.hasCapability('button_light_on')){
                    this.removeCapability('button_light_on');
                }
                if(this.hasCapability('button_light_off')){
                    this.removeCapability('button_light_off');
                }
                await this.setSettings({floodlight_id: ''});
                await this.setStoreValue('floodlight_id', null );
            }

            if (cameraData.enabled != this.getCapabilityValue('onoff')){
                this.log("updateDevice() Camera "+this.getData().id+' motion alarm:'+cameraData.enabled);
                this.setCapabilityValue("onoff", cameraData.enabled).catch(error => this.error(error));
            }

            let camera_offline = false;
            if (cameraData.status == "offline"){
                camera_offline = true;
            }
            if (camera_offline != this.getCapabilityValue('alarm_camera_offline')){
                this.log("updateDevice() Camera "+this.getData().id+' status:'+cameraData.status);
                if (camera_offline == true){
                    if(this.getParent()){
                        this.parent.triggerAlarmCameraOffline(this);
                    }
                }
            }
            this.setCapabilityValue("alarm_camera_offline", camera_offline).catch(error => this.error(error));

            let temp = Math.round((cameraData.signals.temp - 32) * 5 / 9 * 10) / 10;
            this.setCapabilityValue("measure_temperature", temp ).catch(error => this.error(error));

            this.setCapabilityValue("measure_wifi", Math.round(cameraData.signals.wifi*20 )).catch(error => this.error(error));
            this.setCapabilityValue("measure_lfr", Math.round(cameraData.signals.lfr*20 )).catch(error => this.error(error));
            this.setCapabilityValue("measure_battery",  Math.round(cameraData.signals.battery*20 )).catch(error => this.error(error));
            if ( cameraData.signals.battery <= 1){
                this.setCapabilityValue("alarm_battery", true).catch(error => this.error(error));
            }
            else{
                this.setCapabilityValue("alarm_battery", false).catch(error => this.error(error));
            }
        }
    }

    enableCameraMotion(){
        if(this.getParent()){
            this.parent.enableCameraMotion(this.getData().id).catch(error => this.error("enableCameraMotion(): ",error.message));
        }
    }

    disableCameraMotion(){
        if(this.getParent()){
            this.parent.disableCameraMotion(this.getData().id).catch(error => this.error("disableCameraMotion(): ",error.message));
        }
    }

    clearMotionAlert(){
        if (this.getCapabilityValue('alarm_motion') == true){
            this.setCapabilityValue('alarm_motion', false).catch(this.error);
        }
    }

    triggerMotionAlert(timestamp, snapshot, video_id){
        //Check if the event date is newer
        if (timestamp > this.getCapabilityValue("video_timestamp")) {
            this.log("new motion detected on camera: "+this.getName()+" ID: "+ this.getData().id);
            this.setCapabilityValue("video_timestamp", timestamp).catch(this.error);
            if (video_id == null || video_id.source == 'pir' || video_id.source == 'cv_motion'){
                this.setCapabilityValue('alarm_motion', true).catch(this.error);
            }
            if(this.getParent()){
                this.parent.triggerAlarmMotion(this, timestamp, snapshot, video_id);
            }
        }
        
    }

    async getNewCameraSnapshot(){
        if(this.getParent()){
            try{
                const buffer = await this._fetchSnapshotBuffer();
                return this.buffer2stream(buffer);
            }
            catch(error){
                throw error;
            }
        }
    }

    async requestCameraVideo(){
        if(this.getParent()){
            try{
                return await this.parent.requestCameraVideo(this.getData().id);
            }
            catch(error){
                throw error;
            }
        }
    }

    async exportVideoSmb(args){
        if(this.getParent()){
            try{
                return await this.parent.exportVideoSmb(args);
            }
            catch(error){
                throw error;
            }
        }
    }

    async exportVideoFtp(args){
        if(this.getParent()){
            try{
                return await this.parent.exportVideoFtp(args);
            }
            catch(error){
                throw error;
            }
        }
    }

    async setCameraLight(on){
        let cameraId = this.getData().id;
        let floodlightId = this.getStoreValue('floodlight_id');
        if (!floodlightId){
            throw new Error('No Floodlight available');
        }
        if(this.getParent()){
            try{
                return await this.parent.setCameraLight(cameraId, floodlightId, on);
            }
            catch(error){
                throw error;
            }
        }
    }

    // App events =========================================================================
    onAdded() {
        let id = this.getData().id;
        this.log('device added: ', id);

    } // end onAdded

    async onUninit() {
        this.log('device uninit:', this.getData().id);
        await this._cleanupMedia();
    } // end onUninit

    async onDeleted() {
        let id = this.getData().id;
        this.log('device deleted:', id);
        await this._cleanupMedia();
    } // end onDeleted

    /**
     * onSettings is called when the user updates the device's settings.
     * @param {object} event the onSettings event data
     * @param {object} event.oldSettings The old settings object
     * @param {object} event.newSettings The new settings object
     * @param {string[]} event.changedKeys An array of keys changed since the previous version
     * @returns {Promise<string|void>} return a custom message that will be displayed
     */
    async onSettings({ oldSettings, newSettings, changedKeys }) {
        this.log('System settings where changed');
        
    }

}
module.exports = cameraDevice;