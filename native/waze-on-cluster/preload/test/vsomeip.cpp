// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
/* A stand-in for libvsomeip3 as aapd meets it, against vsomeip 3.1's own
 * interface headers: message_impl (virtual bases message and
 * message_base_impl), message_base_impl, payload_impl, and an
 * application_impl whose send(shared_ptr<message>), called through its
 * vtable, prints "sent <service> <method> <payload length>". make_message
 * and make_app make them for the test program (someip.cpp). */
#include <cstdio>
#include <memory>
#include <vector>

#include <vsomeip/message.hpp>
#include <vsomeip/payload.hpp>

#define EXPORT __attribute__((visibility("default")))

namespace vsomeip_v3 {

class EXPORT payload_impl : public payload {
public:
    bool operator==(const payload &o) override { return this == &o; }
    byte_t *get_data() override { return data_.data(); }
    const byte_t *get_data() const override { return data_.data(); }
    void set_data(const byte_t *d, length_t n) override { data_.assign(d, d + n); }
    void set_data(const std::vector<byte_t> &d) override { data_ = d; }
    void set_data(std::vector<byte_t> &&d) override { data_ = std::move(d); }
    length_t get_length() const override { return (length_t)data_.size(); }
    void set_capacity(length_t n) override { data_.reserve(n); }
    bool serialize(serializer *) const override { return false; }
    bool deserialize(deserializer *) override { return false; }

private:
    std::vector<byte_t> data_;
};

class EXPORT message_base_impl : virtual public message_base {
public:
    message_t get_message() const override { return (message_t)service_ << 16 | method_; }
    void set_message(message_t m) override { service_ = (service_t)(m >> 16); method_ = (method_t)m; }
    service_t get_service() const override { return service_; }
    void set_service(service_t s) override { service_ = s; }
    instance_t get_instance() const override { return 1; }
    void set_instance(instance_t) override {}
    method_t get_method() const override { return method_; }
    void set_method(method_t m) override { method_ = m; }
    length_t get_length() const override { return 8; }
    request_t get_request() const override { return 0; }
    client_t get_client() const override { return 0; }
    void set_client(client_t) override {}
    session_t get_session() const override { return 0; }
    void set_session(session_t) override {}
    protocol_version_t get_protocol_version() const override { return 1; }
    interface_version_t get_interface_version() const override { return version_; }
    void set_interface_version(interface_version_t v) override { version_ = v; }
    message_type_e get_message_type() const override { return message_type_e::MT_REQUEST; }
    void set_message_type(message_type_e) override {}
    return_code_e get_return_code() const override { return return_code_e::E_OK; }
    void set_return_code(return_code_e) override {}
    bool is_reliable() const override { return false; }
    void set_reliable(bool) override {}
    bool is_initial() const override { return false; }
    void set_initial(bool) override {}

private:
    service_t service_ = 0;
    method_t method_ = 0;
    interface_version_t version_ = 0;
};

class EXPORT message_impl : virtual public message, virtual public message_base_impl {
public:
    std::shared_ptr<payload> get_payload() const override { return payload_; }
    void set_payload(std::shared_ptr<payload> p) override { payload_ = p; }
    uint8_t get_check_result() const override { return 0; }
    void set_check_result(uint8_t) override {}
    bool is_valid_crc() const override { return true; }
    uid_t get_uid() const override { return 0; }
    gid_t get_gid() const override { return 0; }
    bool serialize(serializer *) const override { return false; }
    bool deserialize(deserializer *) override { return false; }

private:
    std::shared_ptr<payload> payload_;
};

class EXPORT application_impl {
public:
    virtual ~application_impl();
    virtual void send(std::shared_ptr<message> m);
};

application_impl::~application_impl() {}

void application_impl::send(std::shared_ptr<message> m)
{
    std::printf("sent %04x %u %u\n", (unsigned)m->get_service(), (unsigned)m->get_method(),
                (unsigned)(m->get_payload() ? m->get_payload()->get_length() : 0));
}

}  // namespace vsomeip_v3

EXPORT std::shared_ptr<vsomeip_v3::message> make_message(uint16_t service, uint16_t method, const std::vector<uint8_t> &data)
{
    auto m = std::make_shared<vsomeip_v3::message_impl>();
    m->set_service(service);
    m->set_method(method);
    m->set_interface_version(1);
    auto p = std::make_shared<vsomeip_v3::payload_impl>();
    p->set_data(data);
    m->set_payload(p);
    return m;
}

EXPORT vsomeip_v3::application_impl *make_app() { return new vsomeip_v3::application_impl(); }
