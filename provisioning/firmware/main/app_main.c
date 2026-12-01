/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

/*
 * Firmware of the unkernel demo: Wi-Fi provisioning over Bluetooth LE, then an
 * update over the network that provisioning set up.
 *
 * Unprovisioned, it advertises as PROV_XXXXXX and takes the Wi-Fi credentials
 * from esp_prov over a security 2 session (SRP6a, user "wifiprov", the
 * password behind the verifier in sec2_cred.h). Once it has an
 * address it asks its gateway for OTA_PATH; an image of another version is
 * installed and booted, the running version is left alone.
 *
 * The demo's page and test follow these lines, one event each:
 *   APP_VERSION <version>
 *   PROV_START <service name>
 *   PROV_CRED <ssid>
 *   PROV_DONE | PROV_FAILED <reason>
 *   GOT_IP <address>
 *   OTA_CHECK <url>
 *   OTA_UP_TO_DATE <version>
 *   OTA_DONE <new version> | OTA_FAILED <error>
 */
#include <stdio.h>
#include <string.h>
#include "freertos/FreeRTOS.h"
#include "freertos/event_groups.h"
#include "freertos/task.h"
#include "esp_app_desc.h"
#include "esp_event.h"
#include "esp_http_client.h"
#include "esp_https_ota.h"
#include "esp_log.h"
#include "esp_netif.h"
#include "esp_system.h"
#include "esp_wifi.h"
#include "nvs_flash.h"
#include "network_provisioning/manager.h"
#include "network_provisioning/scheme_ble.h"
#include "sec2_cred.h"

/* Where the guest's httpd has the update: HTTP_PORT and UPDATE_DIR in ../../linux.mjs. */
#define OTA_PORT   8070
#define OTA_PATH   "/firmware/app.bin"

#define GOT_IP_BIT    BIT0
#define PROV_END_BIT  BIT1

static const char *TAG = "prov_ota";
static EventGroupHandle_t s_events;
static esp_ip4_addr_t s_gateway;

/* The manager keeps the pointer for as long as the provisioning service runs. */
static const network_prov_security2_params_t s_sec2 = {
    .salt = sec2_salt,
    .salt_len = sizeof(sec2_salt),
    .verifier = sec2_verifier,
    .verifier_len = sizeof(sec2_verifier),
};

static void event_handler(void *arg, esp_event_base_t base, int32_t id, void *data);

/* The manager is done, or was never needed: give its memory and the BLE
 * transport back. While it provisioned it connected the station and judged a
 * failed attempt; from here a lost connection is the application's to bring back. */
static void provisioning_over(void)
{
    network_prov_mgr_deinit();
    ESP_ERROR_CHECK(esp_event_handler_register(WIFI_EVENT, ESP_EVENT_ANY_ID, event_handler, NULL));
    xEventGroupSetBits(s_events, PROV_END_BIT);
}

static void event_handler(void *arg, esp_event_base_t base, int32_t id, void *data)
{
    if (base == NETWORK_PROV_EVENT) {
        switch (id) {
        case NETWORK_PROV_WIFI_CRED_RECV: {
            const wifi_sta_config_t *sta = data;
            printf("PROV_CRED %.*s\n", (int)sizeof(sta->ssid), (const char *)sta->ssid);
            break;
        }
        case NETWORK_PROV_WIFI_CRED_FAIL: {
            const network_prov_wifi_sta_fail_reason_t *reason = data;
            printf("PROV_FAILED %s\n", *reason == NETWORK_PROV_WIFI_STA_AUTH_ERROR ?
                   "authentication" : "access point not found");
            /* Back to waiting for credentials, so esp_prov can be run again. */
            network_prov_mgr_reset_wifi_sm_state_on_failure();
            break;
        }
        case NETWORK_PROV_WIFI_CRED_SUCCESS:
            printf("PROV_DONE\n");
            break;
        case NETWORK_PROV_END:
            provisioning_over();
            break;
        default:
            break;
        }
    } else if (base == WIFI_EVENT) {
        if (id == WIFI_EVENT_STA_START || id == WIFI_EVENT_STA_DISCONNECTED) {
            esp_wifi_connect();
        }
    } else if (base == IP_EVENT && id == IP_EVENT_STA_GOT_IP) {
        const ip_event_got_ip_t *event = data;
        s_gateway = event->ip_info.gw;
        printf("GOT_IP " IPSTR "\n", IP2STR(&event->ip_info.ip));
        xEventGroupSetBits(s_events, GOT_IP_BIT);
    }
}

/* Install the gateway's image unless it is the version that is running. */
static void check_for_update(void)
{
    char url[64];
    snprintf(url, sizeof(url), "http://" IPSTR ":%d" OTA_PATH, IP2STR(&s_gateway), OTA_PORT);
    printf("OTA_CHECK %s\n", url);

    esp_http_client_config_t http = { .url = url, .timeout_ms = 10000, .keep_alive_enable = true };
    esp_https_ota_config_t ota = { .http_config = &http };
    esp_https_ota_handle_t handle = NULL;
    esp_err_t err = esp_https_ota_begin(&ota, &handle);
    if (err != ESP_OK) {
        printf("OTA_FAILED %s\n", esp_err_to_name(err));
        return;
    }

    esp_app_desc_t offered;
    err = esp_https_ota_get_img_desc(handle, &offered);
    if (err == ESP_OK && strncmp(offered.version, esp_app_get_description()->version, sizeof(offered.version)) == 0) {
        esp_https_ota_abort(handle);
        printf("OTA_UP_TO_DATE %s\n", offered.version);
        return;
    }
    if (err == ESP_OK) {
        do {
            err = esp_https_ota_perform(handle);
        } while (err == ESP_ERR_HTTPS_OTA_IN_PROGRESS);
    }
    if (err == ESP_OK && !esp_https_ota_is_complete_data_received(handle)) {
        err = ESP_ERR_INVALID_SIZE;
    }
    if (err != ESP_OK) {
        esp_https_ota_abort(handle);
        printf("OTA_FAILED %s\n", esp_err_to_name(err));
        return;
    }
    err = esp_https_ota_finish(handle);
    if (err != ESP_OK) {
        printf("OTA_FAILED %s\n", esp_err_to_name(err));
        return;
    }
    printf("OTA_DONE %s\n", offered.version);
    esp_restart();
}

void app_main(void)
{
    printf("APP_VERSION %s\n", esp_app_get_description()->version);

    esp_err_t err = nvs_flash_init();
    if (err == ESP_ERR_NVS_NO_FREE_PAGES || err == ESP_ERR_NVS_NEW_VERSION_FOUND) {
        ESP_ERROR_CHECK(nvs_flash_erase());
        err = nvs_flash_init();
    }
    ESP_ERROR_CHECK(err);
    ESP_ERROR_CHECK(esp_netif_init());
    ESP_ERROR_CHECK(esp_event_loop_create_default());
    s_events = xEventGroupCreate();

    ESP_ERROR_CHECK(esp_event_handler_register(NETWORK_PROV_EVENT, ESP_EVENT_ANY_ID, event_handler, NULL));
    ESP_ERROR_CHECK(esp_event_handler_register(IP_EVENT, IP_EVENT_STA_GOT_IP, event_handler, NULL));

    esp_netif_create_default_wifi_sta();
    wifi_init_config_t wifi = WIFI_INIT_CONFIG_DEFAULT();
    ESP_ERROR_CHECK(esp_wifi_init(&wifi));

    network_prov_mgr_config_t prov = {
        .scheme = network_prov_scheme_ble,
        .scheme_event_handler = NETWORK_PROV_SCHEME_BLE_EVENT_HANDLER_FREE_BTDM,
    };
    ESP_ERROR_CHECK(network_prov_mgr_init(prov));

    bool provisioned = false;
    ESP_ERROR_CHECK(network_prov_mgr_is_wifi_provisioned(&provisioned));
    if (!provisioned) {
        uint8_t mac[6];
        char service_name[12];
        ESP_ERROR_CHECK(esp_wifi_get_mac(WIFI_IF_STA, mac));
        snprintf(service_name, sizeof(service_name), "PROV_%02X%02X%02X", mac[3], mac[4], mac[5]);
        ESP_ERROR_CHECK(network_prov_mgr_start_provisioning(NETWORK_PROV_SECURITY_2, &s_sec2, service_name, NULL));
        printf("PROV_START %s\n", service_name);
    } else {
        provisioning_over();
        ESP_ERROR_CHECK(esp_wifi_set_mode(WIFI_MODE_STA));
        ESP_ERROR_CHECK(esp_wifi_start());
    }

    /* esp_prov reads the connection state over BLE after the address arrives:
     * wait until the manager has closed that session before restarting. */
    xEventGroupWaitBits(s_events, GOT_IP_BIT | PROV_END_BIT, pdFALSE, pdTRUE, portMAX_DELAY);
    check_for_update();

    ESP_LOGI(TAG, "idle");
    while (true) {
        vTaskDelay(pdMS_TO_TICKS(10000));
    }
}
